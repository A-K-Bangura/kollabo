export const TASK_STATUSES = ['todo', 'in_progress', 'completed'] as const
export const TASK_PRIORITIES = ['low', 'medium', 'high'] as const
export const ASSIGNMENT_MODES = ['all', 'any'] as const
export const PROJECT_STATUSES = ['active', 'suspended', 'deleted'] as const
export const ACTOR_TYPES = ['member', 'admin'] as const
/**
 * New values are only ever appended: Postgres enums cannot reorder or drop
 * values safely, and old rows keep their meaning.
 */
export const ACTIVITY_ACTIONS = [
  'created',
  'updated',
  'status_changed',
  'assignee_added',
  'assignee_removed',
  'assignee_status_changed',
  'mode_changed',
  'note_edited',
  'note_cleared',
] as const

/**
 * Who owns a Collabo (V3). Exactly one current owner, who is an active member of that Collabo.
 *  established    the owner has set their PIN/passphrase and can use owner-only actions.
 *  setup_required there is an owner, but no credential yet (a legacy Collabo, or after an admin
 *                 reset): owner-only actions stay blocked until a platform administrator
 *                 authorises a single-use setup.
 *  unresolved     a legacy Collabo whose creator cannot be proven. It has no owner and waits in
 *                 the administrators' resolution queue. A transitional state, never a permanent one.
 */
export const OWNERSHIP_STATES = ['established', 'setup_required', 'unresolved'] as const
export const TRANSFER_STATUSES = ['pending', 'accepted', 'cancelled', 'expired'] as const
export const SETUP_GRANT_PURPOSES = ['initial_setup', 'pin_reset', 'admin_assignment'] as const
export const SETUP_GRANT_STATUSES = ['pending', 'used', 'revoked', 'expired'] as const
/** Appended to only: ownership history is an immutable event log. */
export const OWNERSHIP_EVENTS = [
  'created',
  'legacy_assigned',
  'admin_assigned',
  'setup_granted',
  'credential_set',
  'credential_reset',
  'transfer_started',
  'transfer_cancelled',
  'transfer_expired',
  'transfer_accepted',
  /** Too many wrong owner-secret attempts: owner actions are locked for a while. */
  'owner_locked',
  /** A correct owner secret was presented and a short-lived, single-action proof was issued. */
  'proof_issued',
  'secret_changed',
] as const
/** What a fresh owner proof can be used for. A proof is valid for exactly one of these. */
export const OWNER_ACTIONS = [
  'transfer.start',
  'transfer.cancel',
  'settings.update',
  'pin.change',
  /** Open, close, rotate or change the public enrollment link and the membership limit. */
  'enrollment.configure',
  /** Add people by hand to a Collabo that is Managed or has enrollment controls. */
  'members.add',
  /** Give a Managed member a new personal access code (the old one stops working). */
  'credential.reset',
] as const

/**
 * How a Collabo is run. Collaborative (the default, and every project before V3.2): one shared code, and
 * people say who they are. Managed: each member has their own personal access code, and what they can do is
 * decided by the server from that, never by a name they pick. Fixed when the Collabo is created.
 */
export const PROJECT_MODES = ['collaborative', 'managed'] as const

/** Public enrollment: `disabled` has no link at all; `open` accepts people; `closed` shows why it does not. */
export const ENROLLMENT_STATES = ['disabled', 'open', 'closed'] as const
/** Why a link is closed: the owner closed it, or the last place was taken. */
export const ENROLLMENT_CLOSED_REASONS = ['owner', 'full'] as const

/** What the append-only access log records (never a code, a token or a name beyond what is already public to members). */
export const ACCESS_EVENT_KINDS = [
  'enrollment_enabled',
  'enrollment_opened',
  'enrollment_closed',
  'enrollment_full',
  'enrollment_disabled',
  'link_rotated',
  'limit_changed',
  'member_enrolled',
  'credential_issued',
  'credential_reset',
  'credential_revoked',
] as const

/** Why a message exists. `verification_otp` is a phone check, not a task notification. */
export const NOTIFICATION_EVENTS = ['assignment', 'upcoming', 'overdue', 'completion', 'verification_otp'] as const
/**
 * Where a message stands on OUR side (the outbox), separate from what the provider says.
 *  queued     waiting to be sent (or retried)
 *  leased     claimed by one worker right now
 *  submitted  the provider took it (see provider_status for what happened next)
 *  uncertain  sending may or may not have happened and cannot be resolved automatically
 *  failed     will not be sent (a definite rejection, or retries ran out)
 *  cancelled  no longer wanted (task changed, opt-out, pause...) and never sent
 */
export const JOB_STATUSES = ['queued', 'leased', 'submitted', 'uncertain', 'failed', 'cancelled'] as const
/** What the provider reports about a message it accepted. `accepted` is NOT `delivered`. */
export const PROVIDER_STATUSES = ['processing', 'accepted', 'delivered', 'read', 'failed', 'unknown'] as const
export const VERIFICATION_PURPOSES = ['enroll', 'authorise_change', 'reenable', 'remove'] as const
export const VERIFICATION_STATUSES = ['pending', 'verified', 'expired', 'cancelled'] as const
export const CONTACT_EVENTS = [
  'verified_consented',
  'number_changed',
  'opted_out',
  'opted_in_again',
  'removed',
  'admin_cleared',
] as const
/** What the last provider response says about being able to send at all. Anything but `ok` pauses sending. */
export const PROVIDER_HEALTH = [
  'ok',
  'auth_failed',
  'plan_expired',
  'channel_disconnected',
  'quota_exhausted',
  'misconfigured',
] as const

/** The categories an owner (or administrator) can switch on or off for a Collabo. */
export const NOTIFICATION_CATEGORIES = ['assignment', 'upcoming', 'overdue', 'completion'] as const

/** Where reminder dates are calculated until a Collabo says otherwise. */
export const DEFAULT_TIMEZONE = 'Africa/Freetown'

export const LIMITS = {
  projectName: 60,
  personName: 40,
  taskTitle: 120,
  taskDescription: 2000,
  progressNote: 4000,
  /** Project resources (links to things hosted elsewhere). */
  resourceTitle: 120,
  resourceUrl: 2048,
  resourceDescription: 500,
  /** Public enrollment page: the text the owner writes for strangers. */
  enrollmentTitle: 80,
  enrollmentDescription: 500,
  enrollmentGuidelines: 1500,
  /** A membership limit above this is not a Collabo any more. */
  membershipLimitMax: 5000,
  /** Free-text justification attached to privileged admin actions. */
  reason: 500,
  /**
   * How many names one request may add. This only bounds a single request; it is
   * not a cap on how many members a Collabo can have.
   */
  membersPerRequest: 200,
  pageSize: 50,
  /** How many Collabos one browser can stay signed in to at once (the oldest is forgotten beyond this). */
  collabosPerBrowser: 20,
} as const

/**
 * Header naming the member acting on a request. Used for attribution only:
 * the shared access code is what grants access, not this header.
 */
export const MEMBER_HEADER = 'x-member-id'

/** Header carrying a fresh owner proof (see server/ownership/proof.ts). Never a cookie. */
export const OWNER_PROOF_HEADER = 'x-owner-proof'

export type TaskStatus = (typeof TASK_STATUSES)[number]
export type AssignmentMode = (typeof ASSIGNMENT_MODES)[number]
export type ProjectStatus = (typeof PROJECT_STATUSES)[number]
export type ActorType = (typeof ACTOR_TYPES)[number]
export type TaskPriority = (typeof TASK_PRIORITIES)[number]
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number]
export type OwnershipState = (typeof OWNERSHIP_STATES)[number]
export type TransferStatus = (typeof TRANSFER_STATUSES)[number]
export type SetupGrantPurpose = (typeof SETUP_GRANT_PURPOSES)[number]
export type SetupGrantStatus = (typeof SETUP_GRANT_STATUSES)[number]
export type OwnershipEvent = (typeof OWNERSHIP_EVENTS)[number]
export type OwnerAction = (typeof OWNER_ACTIONS)[number]
export type ProjectMode = (typeof PROJECT_MODES)[number]
export type EnrollmentState = (typeof ENROLLMENT_STATES)[number]
export type EnrollmentClosedReason = (typeof ENROLLMENT_CLOSED_REASONS)[number]
export type AccessEventKind = (typeof ACCESS_EVENT_KINDS)[number]
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number]
export type JobStatus = (typeof JOB_STATUSES)[number]
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number]
export type VerificationPurpose = (typeof VERIFICATION_PURPOSES)[number]
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number]
export type ContactEvent = (typeof CONTACT_EVENTS)[number]
export type ProviderHealth = (typeof PROVIDER_HEALTH)[number]
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number]

export const STATUS_LABELS: Record<TaskStatus, string> = {
  todo: 'To Do',
  in_progress: 'In Progress',
  completed: 'Done',
}

export const MODE_LABELS: Record<AssignmentMode, string> = {
  all: 'Everyone',
  any: 'Anyone',
}

export const PRIORITY_LABELS: Record<TaskPriority, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
}
