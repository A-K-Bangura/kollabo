import { relations, sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import {
  ACCESS_EVENT_KINDS,
  ACTIVITY_ACTIONS,
  ACTOR_TYPES,
  ASSIGNMENT_MODES,
  CONTACT_EVENTS,
  DEFAULT_TIMEZONE,
  ENROLLMENT_CLOSED_REASONS,
  ENROLLMENT_STATES,
  JOB_STATUSES,
  NOTIFICATION_EVENTS,
  OWNERSHIP_EVENTS,
  OWNERSHIP_STATES,
  PROJECT_MODES,
  PROJECT_STATUSES,
  PROVIDER_HEALTH,
  PROVIDER_STATUSES,
  SETUP_GRANT_PURPOSES,
  SETUP_GRANT_STATUSES,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TRANSFER_STATUSES,
  VERIFICATION_PURPOSES,
  VERIFICATION_STATUSES,
} from '../../shared/constants.js'

export const notificationEventEnum = pgEnum('notification_event', NOTIFICATION_EVENTS)
export const jobStatusEnum = pgEnum('notification_job_status', JOB_STATUSES)
export const providerStatusEnum = pgEnum('provider_message_status', PROVIDER_STATUSES)
export const verificationPurposeEnum = pgEnum('verification_purpose', VERIFICATION_PURPOSES)
export const verificationStatusEnum = pgEnum('verification_status', VERIFICATION_STATUSES)
export const contactEventEnum = pgEnum('contact_event', CONTACT_EVENTS)
export const providerHealthEnum = pgEnum('provider_health', PROVIDER_HEALTH)
export const ownershipStateEnum = pgEnum('ownership_state', OWNERSHIP_STATES)
export const transferStatusEnum = pgEnum('transfer_status', TRANSFER_STATUSES)
export const setupGrantPurposeEnum = pgEnum('setup_grant_purpose', SETUP_GRANT_PURPOSES)
export const setupGrantStatusEnum = pgEnum('setup_grant_status', SETUP_GRANT_STATUSES)
export const ownershipEventEnum = pgEnum('ownership_event', OWNERSHIP_EVENTS)
export const taskStatusEnum = pgEnum('task_status', TASK_STATUSES)
export const taskPriorityEnum = pgEnum('task_priority', TASK_PRIORITIES)
export const activityActionEnum = pgEnum('activity_action', ACTIVITY_ACTIONS)
export const assignmentModeEnum = pgEnum('assignment_mode', ASSIGNMENT_MODES)
export const projectStatusEnum = pgEnum('project_status', PROJECT_STATUSES)
export const projectModeEnum = pgEnum('project_mode', PROJECT_MODES)
export const enrollmentStateEnum = pgEnum('enrollment_state', ENROLLMENT_STATES)
export const actorTypeEnum = pgEnum('actor_type', ACTOR_TYPES)
export const adminAccountStatusEnum = pgEnum('admin_account_status', ['active', 'deactivated'])

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()

/* -------------------------------------------------------------------------- */
/* Platform administrators                                                    */
/*                                                                            */
/* Completely separate from project access codes. The first five tables are   */
/* owned by Better Auth (the maintained auth library); their shapes follow    */
/* what it requires. `admin_accounts` is Collabo's own status record.         */
/* -------------------------------------------------------------------------- */

export const adminUsers = pgTable('admin_users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  twoFactorEnabled: boolean('two_factor_enabled').default(false),
})

export const adminSessions = pgTable(
  'admin_sessions',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => adminUsers.id, { onDelete: 'cascade' }),
  },
  (table) => [index('admin_sessions_user_idx').on(table.userId)],
)

/** Better Auth's "account" model: holds the password hash for email + password sign-in. */
export const adminAuthAccounts = pgTable(
  'admin_auth_accounts',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => adminUsers.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('admin_auth_accounts_user_idx').on(table.userId)],
)

export const adminVerifications = pgTable(
  'admin_verifications',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('admin_verifications_identifier_idx').on(table.identifier)],
)

/** TOTP secret (encrypted by Better Auth) and hashed backup codes. */
export const adminTwoFactors = pgTable(
  'admin_two_factors',
  {
    id: text('id').primaryKey(),
    secret: text('secret').notNull(),
    backupCodes: text('backup_codes').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => adminUsers.id, { onDelete: 'cascade' }),
    verified: boolean('verified').default(true),
    failedVerificationCount: integer('failed_verification_count').default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
  },
  (table) => [
    index('admin_two_factors_user_idx').on(table.userId),
    index('admin_two_factors_secret_idx').on(table.secret),
  ],
)

/**
 * Collabo's own record per administrator. An admin who is `deactivated` cannot
 * use the admin API even if a session somehow survives, and must change an
 * initial password before doing anything else when `must_change_password` is set.
 */
export const adminAccounts = pgTable('admin_accounts', {
  userId: text('user_id')
    .primaryKey()
    .references(() => adminUsers.id, { onDelete: 'cascade' }),
  status: adminAccountStatusEnum('status').notNull().default('active'),
  mustChangePassword: boolean('must_change_password').notNull().default(false),
  createdByAdminId: text('created_by_admin_id').references(() => adminUsers.id),
  createdAt: createdAt(),
  deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
  deactivatedByAdminId: text('deactivated_by_admin_id').references(() => adminUsers.id),
})

/* -------------------------------------------------------------------------- */
/* Projects and members                                                       */
/* -------------------------------------------------------------------------- */

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** Keyed HMAC of the access code. The plain code is never stored. */
    accessCodeHash: text('access_code_hash').notNull().unique(),
    /** Bumped when the code is regenerated; sessions carrying an older value die. */
    sessionVersion: integer('session_version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * active: normal. suspended: ordinary sessions are refused (423). deleted: a
     * soft delete, invisible to ordinary access and recoverable by an admin.
     */
    status: projectStatusEnum('status').notNull().default('active'),
    /** Kept when a suspended project is soft-deleted, so recovery restores the right state. */
    suspendedAt: timestamp('suspended_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    /** Informational only. Nothing in Collabo enforces plans or billing. */
    planKey: text('plan_key').notNull().default('free'),
    billingStatus: text('billing_status'),

    /**
     * The one current owner (V3): an active member of this very project, enforced by the
     * composite foreign key below. Null only while `ownership_state` is 'unresolved', which is
     * the temporary state of a legacy Collabo waiting for an administrator.
     */
    ownerMemberId: uuid('owner_member_id'),
    /** Defaults to 'unresolved' so a Collabo created by older code lands in the admin queue, not in limbo. */
    ownershipState: ownershipStateEnum('ownership_state').notNull().default('unresolved'),
    /** Rises whenever owner credentials change hands or are reset, which ends every outstanding owner proof. */
    ownerCredentialVersion: integer('owner_credential_version').notNull().default(1),
    /** IANA zone used to decide which calendar day it is for reminders. */
    timezone: text('timezone').notNull().default(DEFAULT_TIMEZONE),
    /** When set, nothing is sent for this Collabo (an administrator's pause). */
    notificationsPausedAt: timestamp('notifications_paused_at', { withTimezone: true }),
    /**
     * collaborative: the shared code and "who are you" (every Collabo before V3.2, and the default).
     * managed: each member has a personal access code and the server decides who they are. Never
     * changes after creation (a trigger refuses it): converting would mean issuing credentials to
     * people who never asked for them.
     */
    mode: projectModeEnum('mode').notNull().default('collaborative'),
  },
  (table) => [
    index('projects_status_idx').on(table.status),
    foreignKey({
      name: 'projects_owner_member_fk',
      columns: [table.ownerMemberId, table.id],
      foreignColumns: [members.id, members.projectId],
    }),
    check(
      'projects_ownership_consistent',
      sql`(${table.ownershipState} = 'unresolved') = (${table.ownerMemberId} is null)`,
    ),
  ],
)

/**
 * Members are never hard-deleted. Removing someone sets is_active = false, so
 * tasks and activity keep pointing at a real row with the right name.
 */
export const members = pgTable(
  'members',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      // Annotated because projects.owner_member_id points back here: without it TypeScript
      // cannot infer the two tables' types from each other.
      .references((): AnyPgColumn => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
  },
  (table) => [
    // Target of the composite foreign keys below: lets other tables prove that
    // a member belongs to the same project as the row referencing it.
    unique('members_id_project_unique').on(table.id, table.projectId),
    uniqueIndex('members_project_name_unique').on(table.projectId, sql`lower(${table.name})`),
  ],
)

/* -------------------------------------------------------------------------- */
/* Tasks                                                                      */
/* -------------------------------------------------------------------------- */

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description'),
    /** The aggregate status, maintained transactionally from the assignees (see shared/task-progress.ts). */
    status: taskStatusEnum('status').notNull().default('todo'),
    priority: taskPriorityEnum('priority').notNull().default('medium'),
    /**
     * V1's single assignee. No longer read: `task_assignees` is the source of truth.
     * It is still kept equal to the first active assignee so an application
     * rollback to V1 keeps showing sensible data. Drop it in a later release.
     */
    assignedToMemberId: uuid('assigned_to_member_id'),
    /** A calendar date (no time, no timezone), returned as 'YYYY-MM-DD'. */
    dueDate: date('due_date', { mode: 'string' }),
    assignmentMode: assignmentModeEnum('assignment_mode').notNull().default('all'),

    // Who created / last changed the task. Exactly one of member / admin.
    createdByMemberId: uuid('created_by_member_id'),
    createdByAdminId: text('created_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
    updatedByMemberId: uuid('updated_by_member_id'),
    updatedByAdminId: text('updated_by_admin_id').references(() => adminUsers.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /** Increases on every change. Group-level edits must present the version they read. */
    version: integer('version').notNull().default(1),
    /**
     * Identifies one "cycle" of a task's deadline. It rises when the due date changes or a completed
     * task is reopened, so a reminder may be sent again for a genuinely new cycle but never twice for
     * the same one (it is part of every reminder's idempotency key).
     */
    scheduleRevision: integer('schedule_revision').notNull().default(1),

    // Completion of the *task* (all assignees, or the group in ANY mode).
    completedByMemberId: uuid('completed_by_member_id'),
    completedByAdminId: text('completed_by_admin_id').references(() => adminUsers.id),
    completedAt: timestamp('completed_at', { withTimezone: true }),

    // The one shared progress note. Every actual change also writes an immutable revision.
    progressNote: text('progress_note'),
    /** 0 = never written. Equals the number of the latest revision. */
    progressNoteVersion: integer('progress_note_version').notNull().default(0),
    noteUpdatedAt: timestamp('note_updated_at', { withTimezone: true }),
    noteUpdatedByMemberId: uuid('note_updated_by_member_id'),
    noteUpdatedByAdminId: text('note_updated_by_admin_id').references(() => adminUsers.id),
    noteUpdatedByName: text('note_updated_by_name'),
  },
  (table) => [
    unique('tasks_id_project_unique').on(table.id, table.projectId),
    // Composite keys: a task can only reference members of its own project,
    // enforced by the database even if application code had a bug.
    foreignKey({
      name: 'tasks_assignee_fk',
      columns: [table.assignedToMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'tasks_created_by_fk',
      columns: [table.createdByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'tasks_updated_by_fk',
      columns: [table.updatedByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'tasks_completed_by_fk',
      columns: [table.completedByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'tasks_note_updated_by_fk',
      columns: [table.noteUpdatedByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    check(
      'tasks_created_by_actor',
      sql`(${table.createdByMemberId} is not null) <> (${table.createdByAdminId} is not null)`,
    ),
    check(
      'tasks_updated_by_actor',
      sql`(${table.updatedByMemberId} is not null) <> (${table.updatedByAdminId} is not null)`,
    ),
    check(
      'tasks_completion_consistent',
      sql`(${table.status} = 'completed') = (${table.completedAt} is not null) and (${table.completedAt} is null) = (${table.completedByMemberId} is null and ${table.completedByAdminId} is null) and (${table.completedByMemberId} is null or ${table.completedByAdminId} is null)`,
    ),
    check(
      'tasks_note_consistent',
      sql`(${table.progressNoteVersion} = 0) = (${table.noteUpdatedAt} is null) and (${table.progressNote} is null or ${table.progressNoteVersion} > 0) and (${table.noteUpdatedByMemberId} is null or ${table.noteUpdatedByAdminId} is null)`,
    ),
    index('tasks_project_status_idx').on(table.projectId, table.status),
    index('tasks_project_due_date_idx').on(table.projectId, table.dueDate),
    index('tasks_project_updated_idx').on(table.projectId, table.updatedAt),
  ],
)

/**
 * One row per assignment of a member to a task. Removing someone sets
 * `removed_at` instead of deleting, so progress history survives; re-adding
 * the same member later starts a fresh row.
 */
export const taskAssignees = pgTable(
  'task_assignees',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull(),
    memberId: uuid('member_id').notNull(),
    /** This member's own progress. In ANY mode, `completed` means they ended the task for the group. */
    status: taskStatusEnum('status').notNull().default('todo'),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
    assignedByMemberId: uuid('assigned_by_member_id'),
    assignedByAdminId: text('assigned_by_admin_id').references(() => adminUsers.id),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedByMemberId: uuid('updated_by_member_id'),
    updatedByAdminId: text('updated_by_admin_id').references(() => adminUsers.id),
    /** Optimistic-concurrency token for this assignee's own progress. */
    version: integer('version').notNull().default(1),
    removedAt: timestamp('removed_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'task_assignees_task_fk',
      columns: [table.taskId, table.projectId],
      foreignColumns: [tasks.id, tasks.projectId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'task_assignees_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'task_assignees_assigned_by_fk',
      columns: [table.assignedByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'task_assignees_updated_by_fk',
      columns: [table.updatedByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    // A member can be actively assigned to a task once; removed rows are history.
    uniqueIndex('task_assignees_active_unique')
      .on(table.taskId, table.memberId)
      .where(sql`${table.removedAt} is null`),
    index('task_assignees_member_idx')
      .on(table.projectId, table.memberId)
      .where(sql`${table.removedAt} is null`),
    index('task_assignees_task_idx').on(table.taskId),
    check(
      'task_assignees_completion_consistent',
      sql`(${table.status} = 'completed') = (${table.completedAt} is not null)`,
    ),
    check(
      'task_assignees_actor',
      sql`(${table.updatedByMemberId} is null or ${table.updatedByAdminId} is null) and (${table.assignedByMemberId} is null or ${table.assignedByAdminId} is null)`,
    ),
  ],
)

/**
 * Immutable history of the shared progress note. A row is added for every
 * actual change; content is null (and is_clear true) for a deliberate clear.
 */
export const taskNoteRevisions = pgTable(
  'task_note_revisions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull(),
    revisionNumber: integer('revision_number').notNull(),
    content: text('content'),
    isClear: boolean('is_clear').notNull().default(false),
    editorType: actorTypeEnum('editor_type').notNull(),
    editorMemberId: uuid('editor_member_id'),
    editorAdminId: text('editor_admin_id').references(() => adminUsers.id),
    /** The editor's name at the time, so history stays readable after renames. */
    editorName: text('editor_name').notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: 'task_note_revisions_task_fk',
      columns: [table.taskId, table.projectId],
      foreignColumns: [tasks.id, tasks.projectId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'task_note_revisions_editor_fk',
      columns: [table.editorMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    unique('task_note_revisions_number_unique').on(table.taskId, table.revisionNumber),
    check('task_note_revisions_clear_consistent', sql`(${table.content} is null) = ${table.isClear}`),
    check(
      'task_note_revisions_editor_actor',
      sql`(${table.editorType} = 'member' and ${table.editorMemberId} is not null and ${table.editorAdminId} is null) or (${table.editorType} = 'admin' and ${table.editorAdminId} is not null and ${table.editorMemberId} is null)`,
    ),
  ],
)

/** Append-only task history (a trigger rejects updates; rows go away only with their task). */
export const taskActivity = pgTable(
  'task_activity',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull(),
    /** The acting member (null when an admin acted). */
    memberId: uuid('member_id'),
    adminId: text('admin_id').references(() => adminUsers.id),
    actorType: actorTypeEnum('actor_type').notNull().default('member'),
    /** The actor's name at the time. Null only on rows that predate V2 (backfilled from members). */
    actorName: text('actor_name'),
    action: activityActionEnum('action').notNull(),
    /** The member this event is about (the assignee added, removed or progressing). */
    subjectMemberId: uuid('subject_member_id'),
    subjectName: text('subject_name'),
    fromStatus: taskStatusEnum('from_status'),
    toStatus: taskStatusEnum('to_status'),
    /** Small, secret-free context: modes, revision numbers, the reason an admin gave. */
    details: jsonb('details'),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: 'task_activity_task_fk',
      columns: [table.taskId, table.projectId],
      foreignColumns: [tasks.id, tasks.projectId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'task_activity_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'task_activity_subject_fk',
      columns: [table.subjectMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    check('task_activity_status_pair', sql`(${table.fromStatus} is null) = (${table.toStatus} is null)`),
    check(
      'task_activity_actor',
      sql`(${table.actorType} = 'member' and ${table.memberId} is not null and ${table.adminId} is null) or (${table.actorType} = 'admin' and ${table.adminId} is not null and ${table.memberId} is null)`,
    ),
    index('task_activity_task_idx').on(table.taskId, table.createdAt),
    index('task_activity_project_created_idx').on(table.projectId, table.createdAt),
    index('task_activity_created_idx').on(table.createdAt),
  ],
)

/* -------------------------------------------------------------------------- */
/* Project resources (V3.1)                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Links a Collabo keeps for itself: documents, folders, communities, tools. Collabo stores the address
 * and a few words about it and never fetches it or hosts the thing it points to.
 *
 * Attribution follows tasks: the person who added or last changed a resource is exactly one of a member
 * or an administrator. Members are never hard-deleted, so the creator of a resource stays known after
 * they are deactivated, and the composite keys make it impossible to attribute a row to a member of
 * another Collabo even if application code had a bug.
 */
export const projectResources = pgTable(
  'project_resources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    /** An absolute http(s) address, in the browser's normalised form. Validated on the way in and again before it becomes a link. */
    url: text('url').notNull(),
    description: text('description'),

    createdByMemberId: uuid('created_by_member_id'),
    createdByAdminId: text('created_by_admin_id').references(() => adminUsers.id),
    createdAt: createdAt(),
    updatedByMemberId: uuid('updated_by_member_id'),
    updatedByAdminId: text('updated_by_admin_id').references(() => adminUsers.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /** Increases on every change. An edit must present the version it was made from. */
    version: integer('version').notNull().default(1),
  },
  (table) => [
    foreignKey({
      name: 'project_resources_created_by_fk',
      columns: [table.createdByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'project_resources_updated_by_fk',
      columns: [table.updatedByMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    check(
      'project_resources_created_by_actor',
      sql`(${table.createdByMemberId} is not null) <> (${table.createdByAdminId} is not null)`,
    ),
    check(
      'project_resources_updated_by_actor',
      sql`(${table.updatedByMemberId} is not null) <> (${table.updatedByAdminId} is not null)`,
    ),
    check('project_resources_title_present', sql`char_length(btrim(${table.title})) > 0`),
    // Defence in depth: the application only stores http(s) addresses, and so does the database.
    check('project_resources_url_http', sql`${table.url} ~* '^https?://[^[:space:]]+$' and char_length(${table.url}) <= 2048`),
    index('project_resources_project_created_idx').on(table.projectId, table.createdAt),
  ],
)

/**
 * Append-only record of privileged admin actions (triggers reject UPDATE and
 * DELETE). `summary` holds a small before/after description and never secrets
 * or raw access codes.
 */
export const adminAuditLogs = pgTable(
  'admin_audit_logs',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    adminId: text('admin_id')
      .notNull()
      .references(() => adminUsers.id),
    adminName: text('admin_name').notNull(),
    adminEmail: text('admin_email').notNull(),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    projectId: uuid('project_id').references(() => projects.id),
    reason: text('reason'),
    summary: jsonb('summary'),
    createdAt: createdAt(),
  },
  (table) => [
    index('admin_audit_logs_created_idx').on(table.createdAt),
    index('admin_audit_logs_project_idx').on(table.projectId, table.createdAt),
    index('admin_audit_logs_admin_idx').on(table.adminId, table.createdAt),
  ],
)

/** Fixed-window counters for throttling access-code guesses and admin logins across serverless instances. */
export const rateLimits = pgTable('rate_limits', {
  key: text('key').primaryKey(),
  attempts: integer('attempts').notNull().default(0),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull().defaultNow(),
})

/* -------------------------------------------------------------------------- */
/* Ownership (V3)                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The current owner's secret (an Argon2id hash; the secret itself is never stored, logged or
 * recoverable). One row per Collabo, and it always belongs to the current owner: a transfer or an
 * administrator's reset replaces it. Failed attempts and the progressive lockout live here so they
 * hold across serverless instances.
 */
export const projectOwnerCredentials = pgTable(
  'project_owner_credentials',
  {
    projectId: uuid('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id').notNull(),
    credentialHash: text('credential_hash').notNull(),
    /** The project's `owner_credential_version` when this secret was set. */
    setAtVersion: integer('set_at_version').notNull(),
    failedAttempts: integer('failed_attempts').notNull().default(0),
    /** How many lockouts in a row: each one lasts longer than the last. Reset by a correct secret. */
    lockLevel: integer('lock_level').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'owner_credentials_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
  ],
)

/**
 * A single-use secret an administrator hands to someone, privately, so they can set (or reset) the
 * owner secret for a Collabo whose owner has none. Only a keyed hash is stored. Created only by an
 * authenticated administrator, always with a reason, and always audited.
 */
export const ownerSetupGrants = pgTable(
  'owner_setup_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id').notNull(),
    purpose: setupGrantPurposeEnum('purpose').notNull(),
    status: setupGrantStatusEnum('status').notNull().default('pending'),
    secretHash: text('secret_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    issuedByAdminId: text('issued_by_admin_id')
      .notNull()
      .references(() => adminUsers.id),
    reason: text('reason').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'owner_setup_grants_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    // Issuing a new grant revokes the previous one, so at most one is ever usable.
    uniqueIndex('owner_setup_grants_one_pending')
      .on(table.projectId)
      .where(sql`${table.status} = 'pending'`),
    check(
      'owner_setup_grants_used_consistent',
      sql`(${table.status} = 'used') = (${table.usedAt} is not null)`,
    ),
  ],
)

/**
 * A pending, accepted, cancelled or expired hand-over of ownership. The old owner keeps ownership
 * until acceptance. Names are copied so the record reads correctly after renames.
 */
export const ownershipTransfers = pgTable(
  'ownership_transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    initiatorMemberId: uuid('initiator_member_id').notNull(),
    recipientMemberId: uuid('recipient_member_id').notNull(),
    initiatorName: text('initiator_name').notNull(),
    recipientName: text('recipient_name').notNull(),
    /** Keyed hash of the acceptance secret. The secret is shown once, to the initiating owner. */
    secretHash: text('secret_hash').notNull(),
    status: transferStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    /** The project's `owner_credential_version` when it was started: acceptance fails if it moved on. */
    initiatingOwnerVersion: integer('initiating_owner_version').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    /** Who ended it when it was not accepted: the owner, or an administrator. */
    resolvedByAdminId: text('resolved_by_admin_id').references(() => adminUsers.id),
  },
  (table) => [
    foreignKey({
      name: 'ownership_transfers_initiator_fk',
      columns: [table.initiatorMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'ownership_transfers_recipient_fk',
      columns: [table.recipientMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    // Exactly one pending transfer per Collabo, enforced by the database.
    uniqueIndex('ownership_transfers_one_pending')
      .on(table.projectId)
      .where(sql`${table.status} = 'pending'`),
    check('ownership_transfers_not_self', sql`${table.initiatorMemberId} <> ${table.recipientMemberId}`),
    check(
      'ownership_transfers_resolved_consistent',
      sql`(${table.status} = 'pending') = (${table.resolvedAt} is null)`,
    ),
    index('ownership_transfers_project_idx').on(table.projectId, table.createdAt),
  ],
)

/**
 * Immutable log of everything that happened to a Collabo's ownership (triggers reject UPDATE and
 * DELETE). Member ids are kept as references and names as snapshots.
 */
export const ownershipHistory = pgTable(
  'ownership_history',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    event: ownershipEventEnum('event').notNull(),
    fromMemberId: uuid('from_member_id'),
    toMemberId: uuid('to_member_id'),
    fromName: text('from_name'),
    toName: text('to_name'),
    /** 'member' (an owner acting), 'admin', or 'system' (an automatic expiry or migration). */
    actorType: text('actor_type').notNull(),
    actorMemberId: uuid('actor_member_id'),
    actorAdminId: text('actor_admin_id').references(() => adminUsers.id),
    actorName: text('actor_name'),
    reason: text('reason'),
    transferId: uuid('transfer_id').references(() => ownershipTransfers.id),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: 'ownership_history_from_fk',
      columns: [table.fromMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'ownership_history_to_fk',
      columns: [table.toMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    check('ownership_history_actor_type', sql`${table.actorType} in ('member', 'admin', 'system')`),
    index('ownership_history_project_idx').on(table.projectId, table.createdAt),
  ],
)

/**
 * Remembers which owner proofs have been used, so each works exactly once. A row is only needed
 * until its proof would have expired anyway; old rows are cleaned up as new ones are written.
 */
export const ownerProofUses = pgTable(
  'owner_proof_uses',
  {
    nonce: text('nonce').primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('owner_proof_uses_expires_idx').on(table.expiresAt)],
)

/* -------------------------------------------------------------------------- */
/* WhatsApp contacts and notifications (V3)                                   */
/* -------------------------------------------------------------------------- */

/**
 * A member's own WhatsApp number, per Collabo (there is no global person account). A row exists
 * only for a number whose owner proved control of it with a code; until then there is only a
 * challenge. The number is encrypted at rest and findable only through a keyed blind index; lists
 * and APIs show a masked form. `opted_out_at` switches messages off without forgetting the
 * verified number, so turning them back on needs a fresh code to that same number.
 */
export const memberWhatsappContacts = pgTable(
  'member_whatsapp_contacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id').notNull(),
    /** AES-256-GCM of the E.164 number (see security/contact-crypto.ts). */
    phoneCiphertext: text('phone_ciphertext').notNull(),
    /** Keyed HMAC of the number: lets the database enforce "one member per number" without decrypting. */
    phoneHash: text('phone_hash').notNull(),
    phoneMasked: text('phone_masked').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
    /** What was agreed to, and when. The exact wording is kept so the record stays true if the text changes. */
    consentVersion: text('consent_version').notNull(),
    consentText: text('consent_text').notNull(),
    consentedAt: timestamp('consented_at', { withTimezone: true }).notNull(),
    optedOutAt: timestamp('opted_out_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'member_whatsapp_contacts_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    unique('member_whatsapp_contacts_member_unique').on(table.projectId, table.memberId),
    // One person per number inside a Collabo: stops two names sharing (or one taking over) a number.
    unique('member_whatsapp_contacts_phone_unique').on(table.projectId, table.phoneHash),
  ],
)

/** One phone check (a code sent to a number). Codes are hashed, expire, and allow few guesses and resends. */
export const memberPhoneVerifications = pgTable(
  'member_phone_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id').notNull(),
    purpose: verificationPurposeEnum('purpose').notNull(),
    status: verificationStatusEnum('status').notNull().default('pending'),
    /** The number the code goes to (encrypted). */
    phoneCiphertext: text('phone_ciphertext').notNull(),
    phoneHash: text('phone_hash').notNull(),
    phoneMasked: text('phone_masked').notNull(),
    /**
     * For `authorise_change`: the NEW number the member wants, to be checked once the number
     * already on file has proved itself. Encrypted; null for every other purpose.
     */
    nextPhoneCiphertext: text('next_phone_ciphertext'),
    nextPhoneHash: text('next_phone_hash'),
    nextPhoneMasked: text('next_phone_masked'),
    /** Keyed hash of the code, bound to this challenge's id and purpose. Never the code. */
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    /** Times a new code was sent for this challenge (the first send does not count). */
    resends: integer('resends').notNull().default(0),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }).notNull().defaultNow(),
    /** False when the number belongs to someone else in this Collabo: nothing is sent, and the answer looks the same. */
    deliverable: boolean('deliverable').notNull().default(true),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'member_phone_verifications_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    // One open check per member: starting another replaces it.
    uniqueIndex('member_phone_verifications_one_pending')
      .on(table.projectId, table.memberId)
      .where(sql`${table.status} = 'pending'`),
    check(
      'member_phone_verifications_resolved_consistent',
      sql`(${table.status} = 'pending') = (${table.resolvedAt} is null)`,
    ),
    index('member_phone_verifications_expires_idx').on(table.expiresAt),
  ],
)

/** Append-only record of consent changes (a trigger rejects UPDATE and DELETE). Numbers appear only masked. */
export const memberWhatsappConsents = pgTable(
  'member_whatsapp_consents',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    memberId: uuid('member_id').notNull(),
    event: contactEventEnum('event').notNull(),
    consentVersion: text('consent_version'),
    phoneMasked: text('phone_masked'),
    actorType: actorTypeEnum('actor_type').notNull().default('member'),
    actorAdminId: text('actor_admin_id').references(() => adminUsers.id),
    reason: text('reason'),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: 'member_whatsapp_consents_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    index('member_whatsapp_consents_member_idx').on(table.projectId, table.memberId, table.createdAt),
  ],
)

/** Which kinds of message a Collabo allows. A member's own consent always overrides these. */
export const projectNotificationSettings = pgTable('project_notification_settings', {
  projectId: uuid('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  assignmentEnabled: boolean('assignment_enabled').notNull().default(true),
  upcomingEnabled: boolean('upcoming_enabled').notNull().default(true),
  overdueEnabled: boolean('overdue_enabled').notNull().default(true),
  /** Off by default: tells the owner when a whole task is completed. */
  completionEnabled: boolean('completion_enabled').notNull().default(false),
  /** Rises on every change; each queued message records the version it was created under. */
  configVersion: integer('config_version').notNull().default(1),
  updatedByMemberId: uuid('updated_by_member_id'),
  updatedByAdminId: text('updated_by_admin_id').references(() => adminUsers.id),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * The outbox: one row per message Collabo intends to send. It is written in the same transaction as
 * the change that caused it, so a change and its message are committed together or not at all, and
 * nothing here depends on the provider being up.
 *
 * `dedupe_key` is what prevents duplicates (task + recipient + kind + schedule revision/date, or
 * the assignment itself). The exact request body is frozen in `payload_ciphertext` before the
 * first attempt and never changes afterwards (a trigger enforces it), so a retry under the same
 * provider idempotency key is byte-for-byte the same request. `task_id` deliberately has no foreign
 * key: delivery records must outlive a deleted task.
 */
export const notificationJobs = pgTable(
  'notification_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id),
    memberId: uuid('member_id').notNull(),
    taskId: uuid('task_id'),
    /** For a verification code: the challenge it belongs to. */
    verificationId: uuid('verification_id'),
    event: notificationEventEnum('event').notNull(),
    /** The task's `schedule_revision` when this was created (0 when not about a task). */
    scheduleRevision: integer('schedule_revision').notNull().default(0),
    /** The Collabo-local calendar date a reminder is for. */
    targetDate: date('target_date', { mode: 'string' }),
    dedupeKey: text('dedupe_key').notNull().unique(),
    /** `project_notification_settings.config_version` when it was created. */
    settingsVersion: integer('settings_version').notNull().default(0),

    status: jobStatusEnum('status').notNull().default('queued'),
    providerStatus: providerStatusEnum('provider_status'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(6),
    /**
     * True once any attempt could have put the message on the wire (an uncertain answer, or an
     * acceptance). From then on the job can no longer simply be cancelled: it must be reconciled.
     */
    maybeSent: boolean('maybe_sent').notNull().default(false),
    /** Not before this moment. */
    dueAt: timestamp('due_at', { withTimezone: true }).notNull().defaultNow(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    /** After this moment the message is no longer worth sending and is dropped unsent. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),

    /** The exact request body, encrypted. Frozen at the first attempt. Purged after retention. */
    payloadCiphertext: text('payload_ciphertext'),
    payloadHash: text('payload_hash'),
    payloadFrozenAt: timestamp('payload_frozen_at', { withTimezone: true }),
    destinationMasked: text('destination_masked'),

    providerMessageId: text('provider_message_id'),
    providerRequestId: text('provider_request_id'),
    providerFailureCode: text('provider_failure_code'),
    lastErrorCode: text('last_error_code'),
    cancellationReason: text('cancellation_reason'),

    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    lastStatusCheckAt: timestamp('last_status_check_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'notification_jobs_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    index('notification_jobs_claim_idx')
      .on(table.nextAttemptAt)
      .where(sql`${table.status} in ('queued', 'leased')`),
    index('notification_jobs_task_idx').on(table.projectId, table.taskId),
    index('notification_jobs_member_idx').on(table.projectId, table.memberId, table.status),
    index('notification_jobs_status_idx').on(table.status, table.createdAt),
    index('notification_jobs_provider_idx')
      .on(table.lastStatusCheckAt)
      .where(sql`${table.status} = 'submitted' and ${table.providerMessageId} is not null`),
    check('notification_jobs_attempts_range', sql`${table.attempts} >= 0 and ${table.attempts} <= ${table.maxAttempts} + 3`),
  ],
)

/** Every send attempt and status check, with what the provider answered (sanitised: never a body, key or full number). */
export const notificationAttempts = pgTable(
  'notification_attempts',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => notificationJobs.id),
    /** 'send' or 'status_check'. */
    kind: text('kind').notNull(),
    attemptNumber: integer('attempt_number').notNull(),
    httpStatus: integer('http_status'),
    /** What Collabo decided: accepted, retry, rejected, paused, conflict, uncertain, ... */
    outcome: text('outcome').notNull(),
    providerStatus: providerStatusEnum('provider_status'),
    errorCode: text('error_code'),
    requestId: text('request_id'),
    retryAfterSeconds: integer('retry_after_seconds'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('notification_attempts_kind', sql`${table.kind} in ('send', 'status_check')`),
    index('notification_attempts_job_idx').on(table.jobId, table.id),
  ],
)

/**
 * The platform-wide switches and what the provider last told us (a single row). `paused_at` is the
 * administrators' kill switch for ALL outbound WhatsApp. `provider_health` is set automatically
 * from provider answers (a rejected key, an expired plan, a disconnected channel, no allowance
 * left) and holds sending until an administrator resumes it.
 */
export const notificationPlatform = pgTable(
  'notification_platform',
  {
    id: integer('id').primaryKey().default(1),
    pausedAt: timestamp('paused_at', { withTimezone: true }),
    pausedReason: text('paused_reason'),
    pausedByAdminId: text('paused_by_admin_id').references(() => adminUsers.id),
    providerHealth: providerHealthEnum('provider_health').notNull().default('ok'),
    providerHealthSince: timestamp('provider_health_since', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    lastRequestId: text('last_request_id'),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    lastDailyRunAt: timestamp('last_daily_run_at', { withTimezone: true }),
    lastDailyRunSummary: jsonb('last_daily_run_summary'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check('notification_platform_singleton', sql`${table.id} = 1`)],
)

/* -------------------------------------------------------------------------- */
/* Public enrollment and Managed projects (V3.2)                              */
/* -------------------------------------------------------------------------- */

/**
 * The owner's public-enrollment and capacity settings for a Collabo. No row means the owner has never
 * touched them (every Collabo before V3.2): nothing changes for it. `membership_limit` counts ACTIVE members
 * including the organiser, and is enforced under a row lock in the application and again by a trigger on `members`.
 */
export const projectEnrollment = pgTable(
  'project_enrollment',
  {
    projectId: uuid('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    state: enrollmentStateEnum('state').notNull().default('disabled'),
    /** Set exactly when the state is `closed`: the owner closed it, or the last place was taken. */
    closedReason: text('closed_reason', { enum: ENROLLMENT_CLOSED_REASONS }),
    /**
     * The random handle half of the public link. The link is `<link_key>.<mac>`, and the mac is derived from a
     * server secret, so this column alone (a database leak) is not enough to join anything. Null while disabled.
     * Rotating the link replaces it.
     */
    linkKey: text('link_key').unique(),
    membershipLimit: integer('membership_limit'),
    title: text('title'),
    description: text('description'),
    guidelines: text('guidelines'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /** Rises on every change, so two owners editing at once cannot silently overwrite each other. */
    version: integer('version').notNull().default(1),
  },
  (table) => [
    check('project_enrollment_limit_positive', sql`${table.membershipLimit} is null or ${table.membershipLimit} > 0`),
    check('project_enrollment_closed_reason', sql`(${table.state} = 'closed') = (${table.closedReason} is not null)`),
    check('project_enrollment_link_present', sql`(${table.state} = 'disabled') = (${table.linkKey} is null)`),
  ],
)

/**
 * One row per completed public join. The pair (project, attempt id) is unique, so a retry of the same
 * attempt finds this row instead of creating a second member. `secret_hash` proves the retry comes from whoever
 * made the attempt; `sealed_credential` (Managed only) is the personal code encrypted under a key that only the
 * browser's own attempt secret can open, kept for a few minutes so an interrupted response can be recovered.
 */
export const enrollmentAttempts = pgTable(
  'enrollment_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    attemptId: uuid('attempt_id').notNull(),
    memberId: uuid('member_id').notNull(),
    secretHash: text('secret_hash').notNull(),
    /** The name as first submitted (lower case), so the same attempt cannot be replayed under another name. */
    nameKey: text('name_key').notNull(),
    sealedCredential: text('sealed_credential'),
    sealedExpiresAt: timestamp('sealed_expires_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    unique('enrollment_attempts_attempt_unique').on(table.projectId, table.attemptId),
    foreignKey({
      name: 'enrollment_attempts_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    index('enrollment_attempts_sealed_idx').on(table.sealedExpiresAt),
  ],
)

/**
 * A Managed member's personal access code, as a keyed hash only: the code itself can never be read back.
 * One row per member. `version` is the session epoch: a reset or a revoke ends every session issued earlier.
 */
export const memberCredentials = pgTable(
  'member_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    memberId: uuid('member_id').notNull(),
    codeHash: text('code_hash').notNull().unique(),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
    /** When the code was last replaced (null if never). */
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
    /** Set when the member is removed: the code stops working and every session ends. */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (table) => [
    unique('member_credentials_member_unique').on(table.projectId, table.memberId),
    foreignKey({
      name: 'member_credentials_member_fk',
      columns: [table.memberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
  ],
)

/**
 * Append-only record of who changed who can get into a Collabo: enrollment settings, the link, credentials
 * issued, reset or revoked. It never holds a code, a token or a link (triggers refuse UPDATE and DELETE).
 */
export const projectAccessEvents = pgTable(
  'project_access_events',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ACCESS_EVENT_KINDS }).notNull(),
    actorMemberId: uuid('actor_member_id'),
    actorAdminId: text('actor_admin_id').references(() => adminUsers.id),
    subjectMemberId: uuid('subject_member_id'),
    /** Small and secret-free: a limit, a state, a count. */
    detail: jsonb('detail'),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: 'project_access_events_actor_fk',
      columns: [table.actorMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    foreignKey({
      name: 'project_access_events_subject_fk',
      columns: [table.subjectMemberId, table.projectId],
      foreignColumns: [members.id, members.projectId],
    }),
    index('project_access_events_project_idx').on(table.projectId, table.createdAt),
  ],
)

export const projectsRelations = relations(projects, ({ many }) => ({
  members: many(members),
  tasks: many(tasks),
}))

export const membersRelations = relations(members, ({ one }) => ({
  project: one(projects, { fields: [members.projectId], references: [projects.id] }),
}))

export const tasksRelations = relations(tasks, ({ one, many }) => ({
  project: one(projects, { fields: [tasks.projectId], references: [projects.id] }),
  assignees: many(taskAssignees),
  activity: many(taskActivity),
  revisions: many(taskNoteRevisions),
}))

export const taskAssigneesRelations = relations(taskAssignees, ({ one }) => ({
  task: one(tasks, { fields: [taskAssignees.taskId], references: [tasks.id] }),
  member: one(members, { fields: [taskAssignees.memberId], references: [members.id] }),
}))

export const taskActivityRelations = relations(taskActivity, ({ one }) => ({
  task: one(tasks, { fields: [taskActivity.taskId], references: [tasks.id] }),
  member: one(members, { fields: [taskActivity.memberId], references: [members.id] }),
}))

export const taskNoteRevisionsRelations = relations(taskNoteRevisions, ({ one }) => ({
  task: one(tasks, { fields: [taskNoteRevisions.taskId], references: [tasks.id] }),
}))
