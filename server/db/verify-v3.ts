import { sql } from 'drizzle-orm'
import type { Database } from './client.js'
import type { VerifyCheck, CheckSeverity } from './verify.js'

async function rows<T>(db: Database, query: ReturnType<typeof sql>): Promise<T[]> {
  const result = await db.execute(query)
  return (result as unknown as { rows: T[] }).rows
}
async function count(db: Database, query: ReturnType<typeof sql>): Promise<number> {
  return Number((await rows<{ n: number | string }>(db, query))[0]?.n ?? 0)
}

/** The safeguards migrations 0006 and 0008 install. If any is missing, the database no longer enforces what the code relies on. */
const EXPECTED_TRIGGERS = [
  'ownership_history_no_update',
  'ownership_history_no_delete',
  'ownership_history_no_truncate',
  'projects_owner_must_be_active_member',
  'members_owner_must_stay_active',
  'notification_attempts_no_update',
  'notification_attempts_no_delete',
  'member_whatsapp_consents_no_update',
  'member_whatsapp_consents_no_delete',
  'notification_jobs_payload_frozen',
] as const

/**
 * Read-only health report for a database migrated to V3 (ownership and messaging). It never
 * changes anything, so it is safe to run against production at any time. `failure` means an
 * invariant is broken and the application should not be pointed at this database; `warning` means
 * something needs a person (a Collabo waiting for an administrator, a stuck message).
 */
export async function verifyV3(db: Database): Promise<VerifyCheck[]> {
  const checks: VerifyCheck[] = []
  const add = (name: string, n: number, severity: CheckSeverity, detail: string) =>
    checks.push({ name, count: n, severity: n === 0 && severity !== 'info' ? 'info' : severity, detail })

  add(
    'Owners who are not active members of their own Collabo',
    await count(
      db,
      sql`select count(*)::int as n from projects p where p.owner_member_id is not null
          and not exists (select 1 from members m where m.id = p.owner_member_id and m.project_id = p.id and m.is_active)`,
    ),
    'failure',
    'Every owner must be an active member of the Collabo they own. Fix by assigning a new owner through the admin area.',
  )
  add(
    'Collabos marked established without an owner secret',
    await count(
      db,
      sql`select count(*)::int as n from projects p where p.ownership_state = 'established'
          and not exists (select 1 from project_owner_credentials c where c.project_id = p.id and c.member_id = p.owner_member_id)`,
    ),
    'failure',
    'An established owner must have a stored secret. Reset the owner secret in the admin area to issue a setup code.',
  )
  add(
    'Owner secrets that do not belong to the current owner',
    await count(
      db,
      sql`select count(*)::int as n from project_owner_credentials c join projects p on p.id = c.project_id
          where p.owner_member_id is distinct from c.member_id`,
    ),
    'failure',
    'A secret must be replaced whenever ownership changes hands.',
  )
  add(
    'Collabos with more than one pending ownership transfer',
    await count(db, sql`select count(*)::int as n from (select project_id from ownership_transfers where status = 'pending' group by project_id having count(*) > 1) x`),
    'failure',
    'Exactly one transfer may be pending per Collabo (a unique index enforces it).',
  )
  add(
    'Collabos whose owner is not confirmed (unresolved)',
    await count(db, sql`select count(*)::int as n from projects where ownership_state = 'unresolved' and status <> 'deleted'`),
    'warning',
    'Legacy Collabos whose creator cannot be proven. They keep working, but owner-only actions are blocked until an administrator names an owner. See `npm run db:v3:report`.',
  )
  add(
    'Collabos whose owner has not finished setup',
    await count(db, sql`select count(*)::int as n from projects where ownership_state = 'setup_required' and status <> 'deleted'`),
    'warning',
    'There is an owner but no secret yet. An administrator issues a single-use setup code from the admin area.',
  )
  add(
    'Transfers still pending after their day was up',
    await count(db, sql`select count(*)::int as n from ownership_transfers where status = 'pending' and expires_at <= now()`),
    'info',
    'Harmless: they are marked expired the next time anyone looks, or by the daily job.',
  )

  const triggers = new Set((await rows<{ tgname: string }>(db, sql`select tgname from pg_trigger where not tgisinternal`)).map((row) => row.tgname))
  const missing = EXPECTED_TRIGGERS.filter((name) => !triggers.has(name))
  add(
    'Database safeguards (triggers) missing',
    missing.length,
    'failure',
    `Missing: ${missing.join(', ')}. Re-apply migrations 0006 and 0008.`,
  )

  add(
    'Collabos without notification settings',
    await count(db, sql`select count(*)::int as n from projects p where not exists (select 1 from project_notification_settings s where s.project_id = p.id)`),
    'warning',
    'Harmless (defaults are created on first use) but migration 0008 should have added them.',
  )
  add(
    'Messages stuck in "leased" for over ten minutes',
    await count(db, sql`select count(*)::int as n from notification_jobs where status = 'leased' and lease_expires_at < now() - interval '10 minutes'`),
    'warning',
    'A worker took them and vanished. The next dispatch takes them over; if this stays above zero, nothing is dispatching.',
  )
  add(
    'Messages waiting more than a day',
    await count(db, sql`select count(*)::int as n from notification_jobs where status = 'queued' and created_at < now() - interval '1 day'`),
    'warning',
    'Sending may be switched off, paused or held by the provider (see the admin Messages page). Old messages expire rather than being sent late.',
  )
  add(
    'Messages whose outcome is unresolved',
    await count(db, sql`select count(*)::int as n from notification_jobs where status = 'uncertain'`),
    'warning',
    'They may or may not have reached the recipient. Review them in the admin Messages page and retry or leave them.',
  )
  add(
    'Message bodies kept past retention',
    await count(db, sql`select count(*)::int as n from notification_jobs where payload_ciphertext is not null and status in ('submitted','failed','cancelled','uncertain') and coalesce(finished_at, updated_at) < now() - interval '35 days'`),
    'warning',
    'The daily job erases the text of finished messages after 30 days. If this is non-zero the daily job has not been running.',
  )
  add(
    'Phone checks kept past retention',
    await count(db, sql`select count(*)::int as n from member_phone_verifications where (status <> 'pending' and resolved_at < now() - interval '8 days') or (status = 'pending' and expires_at < now() - interval '2 days')`),
    'warning',
    'The daily job removes finished phone checks after a week. If this is non-zero the daily job has not been running.',
  )

  // V3.1 (migration 0009): project resources. A deployment on V3.1 code needs the table.
  const hasResources = (await rows<{ present: boolean }>(db, sql`select to_regclass('public.project_resources') is not null as present`))[0]?.present === true
  add(
    'V3.1 migration not applied (no project_resources table)',
    hasResources ? 0 : 1,
    'failure',
    'The Resources page needs migration 0009. Run `npm run db:migrate` against this database, then run this check again.',
  )
  if (hasResources) {
    add(
      'Resource links that are not http(s) addresses',
      await count(db, sql`select count(*)::int as n from project_resources where url !~* '^https?://'`),
      'failure',
      'Resources must be plain web addresses. The database normally refuses anything else, so this means a constraint was dropped.',
    )
  }

  // V3.2 (migrations 0010, 0011): public enrollment and Managed Collabos.
  const hasEnrollment = (await rows<{ present: boolean }>(db, sql`select to_regclass('public.project_enrollment') is not null as present`))[0]?.present === true
  add(
    'V3.2 migration not applied (no project_enrollment table)',
    hasEnrollment ? 0 : 1,
    'failure',
    'Public enrollment and Managed Collabos need migrations 0010 and 0011. Run `npm run db:migrate` against this database, then run this check again.',
  )
  if (hasEnrollment) {
    add(
      'Collabos holding more active members than their limit',
      await count(
        db,
        sql`select count(*)::int as n from project_enrollment e where e.membership_limit is not null
            and (select count(*) from members m where m.project_id = e.project_id and m.is_active) > e.membership_limit`,
      ),
      'failure',
      'The limit is enforced twice (the application and a database trigger), so this means the trigger was dropped. Restore it from migration 0011.',
    )
    add(
      'Managed Collabos whose owner has no working personal access code',
      await count(
        db,
        sql`select count(*)::int as n from projects p where p.mode = 'managed' and p.owner_member_id is not null
            and not exists (select 1 from member_credentials c where c.member_id = p.owner_member_id and c.revoked_at is null)`,
      ),
      'failure',
      'Nobody can sign in as this Collabo’s owner. An administrator can issue a new code from the Collabo’s Members tab.',
    )
    add(
      'Active members of Managed Collabos with no working personal access code',
      await count(
        db,
        sql`select count(*)::int as n from members m join projects p on p.id = m.project_id
            where p.mode = 'managed' and m.is_active
            and not exists (select 1 from member_credentials c where c.member_id = m.id and c.revoked_at is null)`,
      ),
      'warning',
      'These people cannot sign in. The organiser can issue them a code (Members → Reset access code).',
    )
    add(
      'Sealed sign-up codes kept past their few minutes',
      await count(db, sql`select count(*)::int as n from enrollment_attempts where sealed_credential is not null and sealed_expires_at < now() - interval '1 day'`),
      'warning',
      'The daily job erases them. If this is non-zero the daily job has not been running.',
    )
  }

  for (const [label, query] of [
    ['Collabos', 'projects'],
    ['Verified WhatsApp numbers', 'member_whatsapp_contacts'],
    ['Messages in the outbox', 'notification_jobs'],
    ['Ownership history entries', 'ownership_history'],
    ...(hasResources ? ([['Resource links (V3.1)', 'project_resources']] as const) : []),
    ...(hasEnrollment
      ? ([
          ['Managed Collabos (V3.2)', "projects where mode = 'managed'"],
          ['Personal access codes in use (V3.2)', 'member_credentials where revoked_at is null'],
        ] as const)
      : []),
  ] as const) {
    checks.push({
      name: `Rows: ${label}`,
      count: await count(db, sql.raw(`select count(*)::int as n from ${query}`)),
      severity: 'info',
      detail: 'For comparison with what you expect.',
    })
  }
  return checks
}

export interface OwnershipReportRow {
  projectId: string
  name: string
  status: string
  ownershipState: string
  createdAt: string
  activeMembers: number
  totalMembers: number
  currentOwner: string | null
  /** A hint for the administrator, never an assignment: the member listed first. */
  earliestMember: string | null
  pendingSetup: boolean
}

/**
 * The legacy owner reconciliation report: every live Collabo that is not fully set up, and the
 * overall numbers by state. Read-only. Nothing in it is guessed ownership: `earliestMember` is a
 * hint for the person deciding, and an administrator still has to name the owner.
 */
export async function ownershipReport(db: Database): Promise<{ byState: Record<string, number>; waiting: OwnershipReportRow[] }> {
  const byStateRows = await rows<{ ownership_state: string; n: number }>(
    db,
    sql`select ownership_state, count(*)::int as n from projects where status <> 'deleted' group by ownership_state`,
  )
  const waiting = await rows<{
    id: string
    name: string
    status: string
    ownership_state: string
    created_at: Date | string
    active_members: number
    total_members: number
    current_owner: string | null
    earliest_member: string | null
    pending_setup: boolean
  }>(
    db,
    sql`select p.id, p.name, p.status, p.ownership_state, p.created_at,
          (select count(*)::int from members m where m.project_id = p.id and m.is_active) as active_members,
          (select count(*)::int from members m where m.project_id = p.id) as total_members,
          (select m.name from members m where m.id = p.owner_member_id) as current_owner,
          (select m.name from members m where m.project_id = p.id order by m.created_at asc, m.id asc limit 1) as earliest_member,
          exists (select 1 from owner_setup_grants g where g.project_id = p.id and g.status = 'pending' and g.expires_at > now()) as pending_setup
        from projects p
        where p.status <> 'deleted' and p.ownership_state <> 'established'
        order by p.ownership_state, p.created_at`,
  )
  return {
    byState: Object.fromEntries(byStateRows.map((row) => [row.ownership_state, row.n])),
    waiting: waiting.map((row) => ({
      projectId: row.id,
      name: row.name,
      status: row.status,
      ownershipState: row.ownership_state,
      createdAt: new Date(row.created_at).toISOString(),
      activeMembers: row.active_members,
      totalMembers: row.total_members,
      currentOwner: row.current_owner,
      earliestMember: row.earliest_member,
      pendingSetup: row.pending_setup,
    })),
  }
}
