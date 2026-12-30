import type {
  JobStatus,
  NotificationEvent,
  ProviderHealth,
  ProviderStatus,
  ContactEvent,
  VerificationPurpose,
  ActivityAction,
  ActorType,
  AssignmentMode,
  OwnerAction,
  OwnershipEvent,
  OwnershipState,
  SetupGrantPurpose,
  TransferStatus,
  ProjectMode,
  ProjectStatus,
  EnrollmentClosedReason,
  EnrollmentState,
  TaskPriority,
  TaskStatus,
} from './constants.js'

/** JSON shapes returned by the API. Dates are ISO strings; due dates are YYYY-MM-DD. */

export interface ProjectDto {
  id: string
  name: string
  createdAt: string
  /** The one member who owns this Collabo, or null while a legacy Collabo waits for an administrator. */
  ownerMemberId: string | null
  /** Whether the owner can use owner-only actions yet (see OWNERSHIP_STATES). */
  ownershipState: OwnershipState
  /** Collaborative (shared code, pick your name) or Managed (a personal access code each). Fixed at creation. */
  mode: ProjectMode
  /** Who is asking, as the SERVER knows them. Screens use it to decide what to offer; the server enforces it regardless. */
  viewer: ViewerDto
}

/**
 * The caller, as far as the server can tell. In a Managed Collabo `memberId` comes from the verified session and
 * `role` is real. In a Collaborative one nothing is verified, so `memberId` is null (the browser's own choice of
 * name is used) and everyone is a `collaborator` who can do what Collaborative members always could.
 */
export interface ViewerDto {
  memberId: string | null
  role: 'owner' | 'participant' | 'collaborator'
  /** May create and change tasks, resources and members. Always true in a Collaborative Collabo. */
  canManage: boolean
}

/** One Collabo this browser has joined, as listed in the switcher. Never includes the access code. */
export interface CollaboDto {
  id: string
  name: string
  /** 'suspended' Collabos are still listed (so they come back by themselves) but cannot be opened. */
  status: Exclude<ProjectStatus, 'deleted'>
}

export interface CollabosResponse {
  /** The Collabo this browser is currently inside, or null (for example right after leaving one). */
  activeProjectId: string | null
  /** Most recently used first. */
  collabos: CollaboDto[]
}

export interface MemberDto {
  id: string
  name: string
  /** Removed members stay in the list (inactive) so history keeps its names. */
  isActive: boolean
  /** True for the Collabo's one current owner. A badge, not a credential: choosing this name proves nothing. */
  isOwner: boolean
  createdAt: string
  /**
   * Managed Collabos, shown only to the organiser (and administrators): whether this member currently has a working
   * personal access code. Absent for everyone else, and never a code.
   */
  hasAccessCode?: boolean
}

/**
 * Who did something. For a member this is their (unverified) selected name. For a
 * platform admin, project members only ever see "Collabo admin": the real admin
 * identity lives in the admin audit log.
 */
export interface ActorDto {
  type: ActorType
  memberId: string | null
  name: string
}

/**
 * A link a Collabo keeps for itself: a document, a folder, a community, a tool. Collabo stores only
 * the address and these few words about it; the thing itself lives (and is permissioned) elsewhere.
 */
export interface ResourceDto {
  id: string
  title: string
  /** An absolute http(s) address, validated on the way in. */
  url: string
  description: string | null
  createdBy: ActorDto
  createdAt: string
  updatedBy: ActorDto
  updatedAt: string
  /** Increases on every change. An edit must present the version it was made from. */
  version: number
}

/** One person's active assignment to a task and their own progress on it. */
export interface AssigneeDto {
  memberId: string
  status: TaskStatus
  assignedAt: string
  startedAt: string | null
  completedAt: string | null
  updatedAt: string
  /** Send as `expectedAssigneeVersion` when changing this person's progress. */
  version: number
}

export interface TaskDto {
  id: string
  title: string
  description: string | null
  /** The overall status, derived from the assignees (see shared/task-progress.ts). */
  status: TaskStatus
  priority: TaskPriority
  /** ALL: each assignee completes their own part. ANY: one assignee can complete it for the group. */
  assignmentMode: AssignmentMode
  /** The active assignees. Empty only for tasks that predate V2 and were never assigned. */
  assignees: AssigneeDto[]
  /** @deprecated V1 single assignee: the first active assignee. Use `assignees`. */
  assignedToMemberId: string | null
  /** Calendar date, YYYY-MM-DD. */
  dueDate: string | null
  createdByMemberId: string | null
  createdBy: ActorDto
  createdAt: string
  updatedByMemberId: string | null
  updatedBy: ActorDto
  updatedAt: string
  /** Increases on every change. Send it back as `expectedVersion` when editing the task. */
  version: number
  completedByMemberId: string | null
  completedBy: ActorDto | null
  completedAt: string | null
  /** The one shared progress note (plain text), or null. */
  progressNote: string | null
  /** 0 until the first note is written. Send as `expectedNoteVersion` when editing the note. */
  progressNoteVersion: number
  noteUpdatedAt: string | null
  noteUpdatedBy: ActorDto | null
}

export interface ActivityDetails {
  /** What caused an overall status change. */
  trigger?:
    | 'group_completion'
    | 'all_completed'
    | 'reopened'
    | 'assignee_added'
    | 'assignee_removed'
    | 'mode_changed'
    | 'override'
  fromMode?: AssignmentMode
  toMode?: AssignmentMode
  /** Note revision number written by this event. */
  revision?: number
  /** For `updated`: which details changed ('title', 'description', 'priority', 'dueDate'), never their text. */
  changed?: string[]
  /** For `updated` when the deadline moved. */
  dueDate?: { from: string | null; to: string | null }
  /** Why a platform admin did it. */
  reason?: string
}

export interface ActivityDto {
  id: number
  taskId: string
  action: ActivityAction
  /** @deprecated The acting member's id (null when an admin acted). Use `actor`. */
  memberId: string | null
  actor: ActorDto
  /** The person the event is about (who was assigned, removed, or progressed). */
  subject: { memberId: string; name: string } | null
  fromStatus: TaskStatus | null
  toStatus: TaskStatus | null
  details: ActivityDetails | null
  createdAt: string
}

export interface NoteRevisionDto {
  id: string
  revisionNumber: number
  /** null for a deliberate "clear". */
  content: string | null
  isClear: boolean
  editor: ActorDto
  createdAt: string
}

/** A pending ownership hand-over, as everyone in the Collabo may see it. It never includes the secret. */
export interface OwnershipTransferDto {
  id: string
  initiatorMemberId: string
  initiatorName: string
  recipientMemberId: string
  recipientName: string
  createdAt: string
  expiresAt: string
}

/** Who owns the Collabo and whether a hand-over is waiting. Safe for every member to read. */
export interface OwnershipDto {
  ownerMemberId: string | null
  state: OwnershipState
  /** The one transfer waiting to be accepted, if any (expired ones are not shown). */
  transfer: OwnershipTransferDto | null
}

/** A short-lived proof that the owner just presented their secret, good for one action. */
export interface OwnerProofResponse {
  proof: string
  action: OwnerAction
  expiresAt: string
}

export interface StartTransferResponse {
  transfer: OwnershipTransferDto
  /** Shown once. Give it to the recipient privately (not in the Collabo, not in a link). Only a hash is kept. */
  acceptanceSecret: string
}

export interface CreateProjectResponse {
  project: ProjectDto
  members: MemberDto[]
  creatorMemberId: string
  /** The only time the plain access code exists: only its hash is stored. Null for a Managed Collabo (it has no shared code). */
  accessCode: string | null
  /** Managed only: each person's personal access code, shown once, creator first. Hand them out privately. */
  credentials?: CredentialIssueDto[]
}

/** A personal access code, shown exactly once to whoever issued it. */
export interface CredentialIssueDto {
  memberId: string
  name: string
  code: string
}

/* ------------------------------------------------------------------ */
/* Public enrollment                                                  */
/* ------------------------------------------------------------------ */

/** What the owner sees and controls. The `token` is the public link's secret half: show it to the owner only. */
export interface EnrollmentDto {
  /** False until the owner first sets anything up (every Collabo before V3.2). */
  configured: boolean
  state: EnrollmentState
  /** What a visitor would be told right now. */
  status: 'open' | 'closed' | 'full' | 'disabled'
  closedReason: EnrollmentClosedReason | null
  /** Maximum ACTIVE members, the organiser included. Null means no limit. */
  limit: number | null
  /** Active members now. */
  active: number
  /** Places left, or null when there is no limit. */
  remaining: number | null
  /** The public link's token (`/join/<token>`), or null while disabled. */
  token: string | null
  title: string | null
  description: string | null
  guidelines: string | null
  version: number
}

/** What anyone with the link may see. Never a name, a task, a resource or a code. */
export interface PublicEnrollmentDto {
  /** `unavailable` covers a wrong, rotated or switched-off link, a suspended Collabo, and anything else: they look identical. */
  status: 'open' | 'closed' | 'full' | 'unavailable'
  name?: string
  description?: string | null
  guidelines?: string | null
  remaining?: number | null
  mode?: ProjectMode
}

export interface EnrollResponse {
  project: ProjectDto
  member: MemberDto
  /** Managed only: the personal access code, shown once (or again within a few minutes if this is a retry of the same sign-up). */
  credential: { code: string } | null
  /** True when this was a retry and the code can no longer be shown: the person is in, but needs the organiser for a new one. */
  credentialUnavailable: boolean
}

/* ------------------------------------------------------------------ */
/* Platform administration                                            */
/* ------------------------------------------------------------------ */

export interface AdminProfileDto {
  id: string
  name: string
  email: string
  twoFactorEnabled: boolean
  mustChangePassword: boolean
}

export interface AdminOverviewDto {
  projects: { total: number; active: number; suspended: number; deleted: number }
  members: { active: number }
  tasks: { total: number; todo: number; inProgress: number; completed: number }
  /** Counts over the last 7 days. */
  activity: {
    tasksCreated: number
    tasksCompleted: number
    projectsActive: number
    events: number
  }
  /** Tasks from before V2 that still have nobody assigned. */
  tasksNeedingAssignee: number
}

export interface AdminProjectSummaryDto {
  id: string
  name: string
  status: ProjectStatus
  planKey: string
  billingStatus: string | null
  createdAt: string
  suspendedAt: string | null
  deletedAt: string | null
  /** Latest change to the project or any of its tasks. */
  lastActivityAt: string
  activeMembers: number
  tasks: number
  openTasks: number
  mode: ProjectMode
  /** Null until the owner has set up public enrollment or a limit. */
  enrollment: { status: EnrollmentDto['status']; limit: number | null } | null
}

export interface Paged<T> {
  items: T[]
  page: number
  pageSize: number
  /** Present when cheap to compute (project directory). */
  total?: number
  hasMore: boolean
}

export interface AdminAuditEntryDto {
  id: number
  adminId: string
  adminName: string
  adminEmail: string
  action: string
  targetType: string
  targetId: string | null
  projectId: string | null
  reason: string | null
  summary: Record<string, unknown> | null
  createdAt: string
}

/** Which messages a Collabo allows. Each member's own consent still decides who actually gets one. */
export interface NotificationSettingsDto {
  assignment: boolean
  upcoming: boolean
  overdue: boolean
  /** Tells the owner when a whole task is completed. Off by default. */
  completion: boolean
  version: number
  updatedAt: string
}

/** A member's own WhatsApp number and where its setup stands. The number itself is never returned, only a masked form. */
export interface WhatsappStatusDto {
  /** Whether a code can actually be delivered right now (live sending on, key set, nothing paused). */
  available: boolean
  unavailableReason: 'off' | 'dry_run' | 'misconfigured' | 'paused' | null
  /** none: no verified number. active: verified and consented. opted_out: verified, but messages are off. */
  state: 'none' | 'active' | 'opted_out'
  maskedPhone: string | null
  verifiedAt: string | null
  consentedAt: string | null
  optedOutAt: string | null
  /** A code is waiting to be entered. */
  pending: {
    purpose: VerificationPurpose
    /** Where the code was sent (masked). */
    maskedTo: string
    expiresAt: string
    resendsLeft: number
    canResendAt: string
  } | null
  /** What turning messages on means: shown next to the tick box, stored with the consent. */
  consent: { version: string; text: string }
  /** What this Collabo allows to be sent at all. */
  settings: NotificationSettingsDto
  /** An administrator has paused messages for this Collabo. */
  projectPaused: boolean
}

/** What happened when a code was asked for. `delivery` is the honest state: accepted by the provider is not delivered. */
export interface StartVerificationResponse {
  step: 'verify_current' | 'verify_new' | 'verify_removal' | 'verify_reenable' | 'verify'
  maskedTo: string
  expiresAt: string
  resendsLeft: number
  delivery: 'sent' | 'queued' | 'failed'
}

export interface AdminContactDto {
  memberId: string
  memberName: string
  isActive: boolean
  maskedPhone: string
  verifiedAt: string
  optedOutAt: string | null
  consentVersion: string
}

/** One entry in a member's immutable consent record. */
export interface ConsentEntryDto {
  id: number
  event: ContactEvent
  consentVersion: string | null
  maskedPhone: string | null
  actorType: ActorType
  reason: string | null
  createdAt: string
}

/** One entry in a Collabo's immutable ownership log, as administrators see it. */
export interface OwnershipHistoryDto {
  id: number
  event: OwnershipEvent
  fromName: string | null
  toName: string | null
  actorType: 'member' | 'admin' | 'system'
  actorName: string | null
  reason: string | null
  createdAt: string
}

export interface AdminOwnershipCandidateDto {
  memberId: string
  name: string
  isActive: boolean
  createdAt: string
}

/** A Collabo that needs an administrator's attention before its owner can act. */
export interface AdminOwnershipQueueItemDto {
  projectId: string
  projectName: string
  projectStatus: ProjectStatus
  ownershipState: OwnershipState
  ownerName: string | null
  activeMembers: number
  createdAt: string
  /** A hint only: the earliest member listed. Nothing proves they created the Collabo. */
  earliestMember: string | null
  hasPendingSetup: boolean
}

export interface AdminOwnershipDto extends OwnershipDto {
  ownerName: string | null
  credentialSet: boolean
  pendingSetup: { purpose: SetupGrantPurpose; expiresAt: string; attemptsLeft: number } | null
  candidates: AdminOwnershipCandidateDto[]
  history: OwnershipHistoryDto[]
  transferStatusCounts: Partial<Record<TransferStatus, number>>
}

/** An administrator issued a single-use setup secret. Shown once. */
export interface AdminSetupGrantResponse {
  ownership: AdminOwnershipDto
  setupSecret: string
  expiresAt: string
}

export interface AdminAccountDto {
  id: string
  name: string
  email: string
  status: 'active' | 'deactivated'
  twoFactorEnabled: boolean
  mustChangePassword: boolean
  createdAt: string
}

/* ------------------------------------------------------------------ */
/* Messaging operations (administrators)                               */
/* ------------------------------------------------------------------ */

export interface AdminNotificationOverviewDto {
  /** What the deployment is configured to do. No secret is ever included: only whether each is set. */
  config: {
    sendMode: 'off' | 'dry_run' | 'live'
    apiKeyConfigured: boolean
    channelConfigured: boolean
    contactKeyConfigured: boolean
    cronSecretConfigured: boolean
    provider: string
    /** Whether messages have a website address to link back to (the host only, never more). Without one nothing is sent. */
    appUrl: { status: 'ok' | 'missing' | 'invalid' | 'insecure'; host: string | null }
    /** Settings that are set but unusable and so are being ignored (names only). */
    ignoredSettings: string[]
  }
  platform: {
    paused: boolean
    pausedAt: string | null
    pausedReason: string | null
    providerHealth: ProviderHealth
    providerHealthSince: string | null
    lastErrorCode: string | null
    lastRequestId: string | null
    lastSuccessAt: string | null
  }
  /** Our own outbox, by local state. */
  queue: Record<JobStatus, number> & { oldestQueuedAt: string | null }
  /** What the provider reports for the messages it accepted. */
  provider: Record<ProviderStatus, number>
  lastDailyRun: { at: string; summary: Record<string, unknown> | null } | null
}

/** What a connection test found. It sends no message, and never includes the key or the address. */
export interface AdminConnectionCheckDto {
  ok: boolean
  /** A Ziph error code or one of Collabo's (`NETWORK_DNS`, `NO_API_KEY`...). Null when ok. */
  code: string | null
  http: number | null
  requestId: string | null
  /** Where Collabo is sending to (the host only). */
  provider: string
  sendMode: 'off' | 'dry_run' | 'live'
}

export interface AdminJobDto {
  id: string
  projectId: string
  projectName: string
  memberName: string
  event: NotificationEvent
  status: JobStatus
  providerStatus: ProviderStatus | null
  attempts: number
  maxAttempts: number
  /** It may already have reached the provider, so it can be reconciled but never simply dropped. */
  maybeSent: boolean
  destinationMasked: string | null
  taskTitle: string | null
  lastErrorCode: string | null
  providerFailureCode: string | null
  cancellationReason: string | null
  targetDate: string | null
  nextAttemptAt: string
  createdAt: string
  submittedAt: string | null
  finishedAt: string | null
}

export interface AdminJobDetailDto extends AdminJobDto {
  providerMessageId: string | null
  attemptLog: Array<{
    kind: 'send' | 'status_check'
    attemptNumber: number
    httpStatus: number | null
    outcome: string
    providerStatus: ProviderStatus | null
    errorCode: string | null
    requestId: string | null
    retryAfterSeconds: number | null
    at: string
  }>
}
