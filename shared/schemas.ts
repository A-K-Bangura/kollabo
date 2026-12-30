import { z } from 'zod'
import { normalizeAccessCode } from './access-code.js'
import {
  ASSIGNMENT_MODES,
  JOB_STATUSES,
  LIMITS,
  NOTIFICATION_EVENTS,
  OWNER_ACTIONS,
  PROJECT_MODES,
  PROJECT_STATUSES,
  TASK_PRIORITIES,
  TASK_STATUSES,
} from './constants.js'
import { normalizeOneTimeSecret } from './one-time-secret.js'
import { parseResourceUrl } from './resource-url.js'
import { normalizePhone, PHONE_HELP } from './phone.js'
import { isValidTimeZone } from './timezone.js'
import { normalizeOwnerSecret, OWNER_SECRET_MAX, ownerSecretProblem } from './owner-secret.js'

const requiredText = (label: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${label} is required`)
    .max(max, `${label} must be ${max} characters or fewer`)

export const projectNameSchema = requiredText('Collabo name', LIMITS.projectName)

export const personNameSchema = requiredText('Name', LIMITS.personName).transform((value) =>
  value.replace(/\s+/g, ' '),
)

export const taskTitleSchema = requiredText('Title', LIMITS.taskTitle)

/** Empty text is stored as no description at all. */
export const taskDescriptionSchema = z
  .string()
  .trim()
  .max(LIMITS.taskDescription, `Description must be ${LIMITS.taskDescription} characters or fewer`)
  .nullable()
  .transform((value) => (value === null || value === '' ? null : value))

export const uuidSchema = z.uuid('Invalid id')

/** A calendar date such as 2026-10-10 (never a timestamp, so no timezone drift). */
export const dueDateSchema = z.iso.date('Use a valid date')

export const taskStatusSchema = z.enum(TASK_STATUSES)
export const assignmentModeSchema = z.enum(ASSIGNMENT_MODES)

/** The shared progress note: plain text, never HTML. Blank is not allowed (clearing is its own action). */
export const progressNoteSchema = z
  .string()
  .trim()
  .min(1, 'Write something, or use "Clear note" to remove it')
  .max(LIMITS.progressNote, `The note must be ${LIMITS.progressNote} characters or fewer`)

/**
 * A note sent along with a progress change. Blank means "leave the existing note alone":
 * an empty optional field is never confused with deliberately clearing the note.
 */
const optionalNoteSchema = z
  .string()
  .trim()
  .max(LIMITS.progressNote, `The note must be ${LIMITS.progressNote} characters or fewer`)
  .optional()
  .transform((value) => (value === '' ? undefined : value))

/** Why a privileged action was taken. Recorded in the audit log. */
export const reasonSchema = z
  .string()
  .trim()
  .min(3, 'Give a short reason')
  .max(LIMITS.reason, `The reason must be ${LIMITS.reason} characters or fewer`)

const noteVersionSchema = z.number().int().min(0)

/** A list of member ids with duplicates removed (order kept). */
const memberIdListSchema = z
  .array(uuidSchema)
  .min(1, 'Choose at least one person')
  .transform((ids) => [...new Set(ids)])
export const taskPrioritySchema = z.enum(TASK_PRIORITIES)

export const accessCodeSchema = z
  .string()
  .max(64, 'That code is too long')
  .transform((value, ctx) => {
    const code = normalizeAccessCode(value)
    if (code === null) {
      ctx.issues.push({
        code: 'custom',
        message: 'Enter a code like K7QM-2XPA-9WTH',
        input: value,
      })
      return z.NEVER
    }
    return code
  })

/**
 * An owner PIN or passphrase (see shared/owner-secret.ts). Hashed on the server and never
 * returned, logged or recoverable: forgetting it means an administrator resets it.
 */
export const ownerSecretSchema = z
  .string()
  .max(OWNER_SECRET_MAX + 64, `Use ${OWNER_SECRET_MAX} characters or fewer`)
  .transform((value, ctx) => {
    const problem = ownerSecretProblem(value)
    if (problem) {
      ctx.issues.push({ code: 'custom', message: problem, input: value })
      return z.NEVER
    }
    return normalizeOwnerSecret(value)
  })

export const createProjectSchema = z.object({
  name: projectNameSchema,
  /** How the Collabo is run. Fixed for its whole life. */
  mode: z.enum(PROJECT_MODES).default('collaborative'),
  creatorName: personNameSchema,
  memberNames: z.array(personNameSchema).max(LIMITS.membersPerRequest).default([]),
  /** The creator becomes the Collabo's owner and protects owner-only actions with this. */
  ownerSecret: ownerSecretSchema,
})

/** What someone typed or pasted as a single-use secret; anything malformed is rejected without saying why. */
export const oneTimeSecretSchema = z
  .string()
  .max(64, 'That code is too long')
  .transform((value, ctx) => {
    const secret = normalizeOneTimeSecret(value)
    if (secret === null) {
      ctx.issues.push({ code: 'custom', message: 'Enter a code like K7QM2-XPA9W-TH4RJ-8DNCE', input: value })
      return z.NEVER
    }
    return secret
  })

/** Presenting the owner secret to get a proof for one action. */
export const ownerVerifySchema = z.object({
  action: z.enum(OWNER_ACTIONS),
  /** Not validated against the policy: it is only compared with the stored hash. */
  secret: z.string().min(1, 'Enter your PIN or passphrase').max(OWNER_SECRET_MAX + 64),
})

export const startTransferSchema = z.object({ recipientMemberId: uuidSchema })

/** The recipient accepting: the secret they were given, and the owner secret they choose for themselves. */
export const acceptTransferSchema = z.object({
  transferSecret: oneTimeSecretSchema,
  newOwnerSecret: ownerSecretSchema,
})

/** An owner finishing setup with the single-use secret an administrator gave them. */
export const completeSetupSchema = z.object({
  setupSecret: oneTimeSecretSchema,
  ownerSecret: ownerSecretSchema,
})

export const changeOwnerSecretSchema = z.object({ newOwnerSecret: ownerSecretSchema })

/** An administrator naming who owns a Collabo (always with a reason, which is audited). */
export const adminAssignOwnerSchema = z.object({ memberId: uuidSchema, reason: reasonSchema })

/** Asking for a code for this number. The country code is required; spaces and dashes are forgiven. */
export const startVerificationSchema = z.object({
  phone: z
    .string()
    .max(40, 'That number is too long')
    .transform((value, ctx) => {
      const phone = normalizePhone(value)
      if (phone === null) {
        ctx.issues.push({ code: 'custom', message: PHONE_HELP, input: value })
        return z.NEVER
      }
      return phone
    }),
})

/** The six-digit code, and (when it completes setting up messages) the explicit agreement. */
export const verifyCodeSchema = z.object({
  code: z
    .string()
    .transform((value) => value.replace(/\s/g, ''))
    .pipe(z.string().regex(/^[0-9]{6}$/, 'Enter the 6-digit code')),
  consent: z.boolean().optional(),
})

/** Switching message categories on or off for a Collabo. */
export const notificationSettingsPatchSchema = z
  .object({
    assignment: z.boolean().optional(),
    upcoming: z.boolean().optional(),
    overdue: z.boolean().optional(),
    completion: z.boolean().optional(),
  })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), { message: 'Nothing to change.' })

export const adminNotificationSettingsPatchSchema = notificationSettingsPatchSchema.and(
  z.object({ reason: reasonSchema }),
)

/**
 * What the front door accepts: a Collaborative Collabo's shared code (three groups of four) or a Managed member's
 * personal access code (four groups of five). They are told apart by shape; anything else is a plain format error.
 */
export const sessionCodeSchema = z
  .string()
  .max(64, 'That code is too long')
  .transform((value, ctx) => {
    const project = normalizeAccessCode(value)
    if (project !== null) return { kind: 'project' as const, code: project }
    const personal = normalizeOneTimeSecret(value)
    if (personal !== null) return { kind: 'personal' as const, code: personal }
    ctx.issues.push({ code: 'custom', message: 'Enter a code like K7QM-2XPA-9WTH or K7QM2-XPA9W-TH4RJ-8DNCE', input: value })
    return z.NEVER
  })

export const createSessionSchema = z.object({ code: sessionCodeSchema })

/** Switch to another Collabo this browser has already joined. */
export const switchCollaboSchema = z.object({ projectId: uuidSchema })

/** Add one person (`name`) or several at once (`names`, e.g. pasted from a list). */
export const createMemberSchema = z
  .object({
    name: personNameSchema.optional(),
    names: z.array(personNameSchema).min(1).max(LIMITS.membersPerRequest).optional(),
  })
  .refine((input) => input.name !== undefined || input.names !== undefined, {
    message: 'Enter a name',
    path: ['name'],
  })

export const renameMemberSchema = z.object({ name: personNameSchema })

/** Deactivating a member who still has unfinished work needs a decision about that work. */
export const deactivateMemberSchema = z.object({
  reassignToMemberId: uuidSchema.nullable().optional(),
})

export const createTaskSchema = z
  .object({
    title: taskTitleSchema,
    description: taskDescriptionSchema.optional(),
    /** The people responsible. At least one is required. */
    assigneeIds: memberIdListSchema.optional(),
    /** V1 compatibility: a single assignee. Equivalent to assigneeIds: [id]. */
    assignedToMemberId: uuidSchema.nullable().optional(),
    assignmentMode: assignmentModeSchema.default('all'),
    dueDate: dueDateSchema.nullable().optional(),
    priority: taskPrioritySchema.default('medium'),
  })
  .refine((input) => (input.assigneeIds?.length ?? 0) > 0 || !!input.assignedToMemberId, {
    message: 'Choose at least one person',
    path: ['assigneeIds'],
  })

const UPDATABLE_TASK_FIELDS = [
  'title',
  'description',
  'assigneeIds',
  'assignedToMemberId',
  'assignmentMode',
  'dueDate',
  'priority',
] as const

/**
 * Edits the task itself (details, who is assigned, who must complete it). A person's
 * own progress is not edited here: see setAssigneeStatusSchema.
 */
export const updateTaskSchema = z
  .object({
    /** The task `version` the editor loaded. A mismatch means a 409 conflict. */
    expectedVersion: z.number().int().min(1),
    title: taskTitleSchema.optional(),
    description: taskDescriptionSchema.optional(),
    assigneeIds: memberIdListSchema.optional(),
    assignedToMemberId: uuidSchema.nullable().optional(),
    assignmentMode: assignmentModeSchema.optional(),
    /** Required when switching modes on a task that already has progress. */
    confirmModeChange: z.boolean().optional(),
    dueDate: dueDateSchema.nullable().optional(),
    priority: taskPrioritySchema.optional(),
    /** V1 allowed setting the task's status directly. Overall status now follows the assignees. */
    status: z.unknown().optional(),
    reason: reasonSchema.optional(),
  })
  .refine((input) => input.status === undefined, {
    message: 'A task’s status follows its assignees. Change someone’s progress instead.',
    path: ['status'],
  })
  .refine(
    (input) =>
      UPDATABLE_TASK_FIELDS.some((field) => input[field] !== undefined),
    { message: 'Nothing to update.' },
  )

/** One person's own progress (or, for ANY tasks, completing the task for the group). */
export const setAssigneeStatusSchema = z
  .object({
    status: taskStatusSchema,
    /** The assignee's `version` the caller loaded: others progressing does not conflict, only changes to this person do. */
    expectedAssigneeVersion: z.number().int().min(1),
    /** Optional: replaces the shared note. Leave out to keep the existing note. */
    note: optionalNoteSchema,
    expectedNoteVersion: noteVersionSchema.optional(),
    /** Required when an admin changes someone else's progress. */
    reason: reasonSchema.optional(),
  })
  .refine((input) => input.note === undefined || input.expectedNoteVersion !== undefined, {
    message: 'expectedNoteVersion is required when sending a note',
    path: ['expectedNoteVersion'],
  })

/** Explicitly reopen a task that was completed for the group (ANY mode). */
export const reopenTaskSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    note: optionalNoteSchema,
    expectedNoteVersion: noteVersionSchema.optional(),
    reason: reasonSchema.optional(),
  })
  .refine((input) => input.note === undefined || input.expectedNoteVersion !== undefined, {
    message: 'expectedNoteVersion is required when sending a note',
    path: ['expectedNoteVersion'],
  })

export const editNoteSchema = z.object({
  content: progressNoteSchema,
  expectedNoteVersion: noteVersionSchema,
  reason: reasonSchema.optional(),
})

/** `?limit=` and `?before=` for histories (activity ids, note revision numbers). */
export const historyQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(100),
  before: z.coerce.number().int().min(1).optional(),
})

/** Page-numbered listings (admin directories). */
export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(LIMITS.pageSize),
  page: z.coerce.number().int().min(1).default(1),
})

/* -------------------------------------------------------------------------- */
/* Platform administration                                                    */
/* -------------------------------------------------------------------------- */

/** `?search=&status=&sort=` for the admin project directory. */
export const adminProjectsQuerySchema = pageQuerySchema.extend({
  search: z.string().trim().max(80).optional(),
  status: z.enum(['all', ...PROJECT_STATUSES]).default('all'),
  sort: z.enum(['activity', 'name', 'created', 'size']).default('activity'),
})

/** `?projectId=&adminId=&action=` for the audit log. */
export const adminAuditQuerySchema = pageQuerySchema.extend({
  projectId: uuidSchema.optional(),
  adminId: z.string().trim().min(1).max(64).optional(),
  action: z.string().trim().min(1).max(64).optional(),
})

/** `?state=` for the ownership resolution queue. */
export const adminOwnershipQueueQuerySchema = pageQuerySchema.extend({
  state: z.enum(['all', 'unresolved', 'setup_required']).default('all'),
})

/** `?status=&event=&projectId=` for the message queue. */
export const adminJobsQuerySchema = pageQuerySchema.extend({
  status: z.enum(['all', ...JOB_STATUSES]).default('all'),
  event: z.enum(['all', ...NOTIFICATION_EVENTS]).default('all'),
  projectId: uuidSchema.optional(),
})

/** The IANA time zone a Collabo's reminder dates are worked out in (always with a reason). */
export const adminTimezoneSchema = z.object({
  timezone: z.string().trim().max(64).refine(isValidTimeZone, 'Use a time zone name such as Africa/Freetown'),
  reason: reasonSchema,
})

/** Actions that must always be explained. */
export const requiredReasonBodySchema = z.object({ reason: reasonSchema })

/** Actions where explaining is optional (it is recorded when given). */
export const optionalReasonBodySchema = z.object({ reason: reasonSchema.optional() })

export const adminRenameProjectSchema = z.object({
  name: projectNameSchema,
  reason: reasonSchema.optional(),
})

export const adminEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email must be 254 characters or fewer')
  .pipe(z.email('Enter a valid email address'))

export const createAdminSchema = z.object({
  name: personNameSchema,
  email: adminEmailSchema,
})

/** What the browser sends (before defaults and transforms are applied). */
export type CreateProjectInput = z.input<typeof createProjectSchema>
export type CreateTaskInput = z.input<typeof createTaskSchema>
export type EnrollInput = z.input<typeof enrollSchema>
export type EnrollmentUpdateInput = z.input<typeof enrollmentUpdateSchema>
export type CreateResourceInput = z.input<typeof createResourceSchema>
export type UpdateResourceInput = z.input<typeof updateResourceSchema>
export type UpdateTaskInput = z.input<typeof updateTaskSchema>
export type SetAssigneeStatusInput = z.input<typeof setAssigneeStatusSchema>
export type ReopenTaskInput = z.input<typeof reopenTaskSchema>
export type EditNoteInput = z.input<typeof editNoteSchema>

/* -------------------------------------------------------------------------- */
/* Project resources                                                          */
/* -------------------------------------------------------------------------- */

export const resourceTitleSchema = requiredText('Title', LIMITS.resourceTitle)

/** The address to store: an absolute http(s) link, in its normalised form. Anything else is refused with a plain message. */
export const resourceUrlSchema = z
  .string()
  .max(LIMITS.resourceUrl + 256, `The web address must be ${LIMITS.resourceUrl} characters or fewer`)
  .transform((value, ctx) => {
    const parsed = parseResourceUrl(value)
    if (!parsed.ok) {
      ctx.issues.push({ code: 'custom', message: parsed.message, input: value })
      return z.NEVER
    }
    return parsed.href
  })

/** Empty text is stored as no description at all. */
export const resourceDescriptionSchema = z
  .string()
  .trim()
  .max(LIMITS.resourceDescription, `Description must be ${LIMITS.resourceDescription} characters or fewer`)
  .nullable()
  .transform((value) => (value === null || value === '' ? null : value))

export const createResourceSchema = z.object({
  title: resourceTitleSchema,
  url: resourceUrlSchema,
  description: resourceDescriptionSchema.optional(),
})

/**
 * Changing a resource. Like tasks, an edit names the version it was made from, so two people
 * editing at once never silently overwrite each other (the second gets a 409).
 */
export const updateResourceSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    title: resourceTitleSchema.optional(),
    url: resourceUrlSchema.optional(),
    description: resourceDescriptionSchema.optional(),
    /** Why an administrator did it (recorded in the audit log). Ignored for members. */
    reason: reasonSchema.optional(),
  })
  .refine((input) => input.title !== undefined || input.url !== undefined || input.description !== undefined, {
    message: 'Nothing to change.',
  })

/* -------------------------------------------------------------------------- */
/* Public enrollment                                                          */
/* -------------------------------------------------------------------------- */

/** Random, made by the browser: names one sign-up so a retry cannot create a second member. */
export const attemptIdSchema = z.uuid('Invalid sign-up')
/** Random and kept by the browser: proves a retry comes from whoever made the attempt. Never stored, only its hash. */
export const attemptSecretSchema = z.string().min(22).max(128).regex(/^[A-Za-z0-9_-]+$/, 'Invalid sign-up')

export const enrollSchema = z.object({
  attemptId: attemptIdSchema,
  attemptSecret: attemptSecretSchema,
  displayName: personNameSchema,
  acceptGuidelines: z.boolean().optional(),
})

export const enrollConfirmSchema = z.object({ attemptId: attemptIdSchema, attemptSecret: attemptSecretSchema })

const optionalPublicText = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${label} must be ${max} characters or fewer`)
    .nullable()
    .transform((value) => (value === null || value === '' ? null : value))

export const membershipLimitSchema = z
  .number()
  .int('Use a whole number')
  .min(1, 'The limit must be at least 1')
  .max(LIMITS.membershipLimitMax, `The limit can be at most ${LIMITS.membershipLimitMax}`)

/**
 * The owner changing public enrollment. Every field is optional but at least one thing must change.
 * `action`: open (turn the link on, or reopen it), close, disable (no link at all), rotate (a new link).
 */
export const enrollmentUpdateSchema = z
  .object({
    expectedVersion: z.number().int().min(0),
    action: z.enum(['open', 'close', 'disable', 'rotate']).optional(),
    limit: membershipLimitSchema.nullable().optional(),
    title: optionalPublicText('The title', LIMITS.enrollmentTitle).optional(),
    description: optionalPublicText('The description', LIMITS.enrollmentDescription).optional(),
    guidelines: optionalPublicText('The guidelines', LIMITS.enrollmentGuidelines).optional(),
  })
  .refine(
    (input) =>
      input.action !== undefined ||
      input.limit !== undefined ||
      input.title !== undefined ||
      input.description !== undefined ||
      input.guidelines !== undefined,
    { message: 'Nothing to change.' },
  )

/** An administrator switching public enrollment off for a Collabo (abuse, a mistake, a request). They never turn it on. */
export const adminEnrollmentSchema = z.object({
  action: z.enum(['close', 'disable', 'rotate']),
  reason: reasonSchema,
})

/** Resetting a Managed member's personal access code. An administrator must say why; the owner presents a proof instead. */
export const credentialResetSchema = z.object({ reason: reasonSchema.optional() })
