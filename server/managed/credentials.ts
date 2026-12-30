import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { AccessEventKind } from '../../shared/constants.js'
import { normalizeOneTimeSecret } from '../../shared/one-time-secret.js'
import type { Actor } from '../actors.js'
import type { Database } from '../db/client.js'
import { memberCredentials, members, projectAccessEvents } from '../db/schema.js'
import { generateOneTimeSecret, hashesMatch, keyedHash } from '../security/tokens.js'

/**
 * A Managed member's personal access code: twenty characters (about 99 bits) from the same look-alike-free alphabet
 * as the other secrets, shown once and kept only as a keyed hash. It is found from the code alone (like a project
 * code), so the hash is an HMAC under a server secret rather than a salted slow hash: a database leak reveals
 * nothing guessable, and with this much entropy online guessing is hopeless even before the rate limit.
 */
const PURPOSE = 'managed-access-code'

export function hashPersonalCode(canonical: string): string {
  return keyedHash(PURPOSE, canonical)
}

/** Who did it, for the access log: a member, an administrator, or the system (a person joining through the public link). */
export type EventActor = Actor | { type: 'system' }

export async function recordAccessEvent(
  db: Database,
  input: {
    projectId: string
    kind: AccessEventKind
    actor: EventActor
    subjectMemberId?: string | null
    /** Small and secret-free: a limit, a state, a count. Never a code, a token or a link. */
    detail?: Record<string, unknown> | null
  },
): Promise<void> {
  await db.insert(projectAccessEvents).values({
    projectId: input.projectId,
    kind: input.kind,
    actorMemberId: input.actor.type === 'member' ? input.actor.memberId : null,
    actorAdminId: input.actor.type === 'admin' ? input.actor.adminId : null,
    subjectMemberId: input.subjectMemberId ?? null,
    detail: input.detail ?? null,
  })
}

/**
 * Gives a member a NEW personal access code and returns it (the only time it exists in the clear). Whatever code
 * they had stops working and every session signed in with it ends, because the epoch rises. Used to issue the
 * first code, to reset a lost one, and to give a returning member a fresh one.
 */
export async function issueCredential(
  db: Database,
  input: { projectId: string; memberId: string; actor: EventActor; kind: 'credential_issued' | 'credential_reset' },
): Promise<string> {
  const code = generateOneTimeSecret()
  const codeHash = hashPersonalCode(code)
  const [existing] = await db
    .select({ id: memberCredentials.id })
    .from(memberCredentials)
    .where(and(eq(memberCredentials.projectId, input.projectId), eq(memberCredentials.memberId, input.memberId)))
  if (existing) {
    await db
      .update(memberCredentials)
      .set({
        codeHash,
        version: sql`${memberCredentials.version} + 1`,
        rotatedAt: sql`now()`,
        revokedAt: null,
      })
      .where(eq(memberCredentials.id, existing.id))
  } else {
    await db.insert(memberCredentials).values({ projectId: input.projectId, memberId: input.memberId, codeHash })
  }
  await recordAccessEvent(db, { projectId: input.projectId, kind: input.kind, actor: input.actor, subjectMemberId: input.memberId })
  return code
}

/** The code stops working and every session signed in with it ends. A no-op for someone who never had one. */
export async function revokeCredential(
  db: Database,
  input: { projectId: string; memberId: string; actor: EventActor },
): Promise<void> {
  const revoked = await db
    .update(memberCredentials)
    .set({ revokedAt: sql`now()`, version: sql`${memberCredentials.version} + 1` })
    .where(
      and(
        eq(memberCredentials.projectId, input.projectId),
        eq(memberCredentials.memberId, input.memberId),
        isNull(memberCredentials.revokedAt),
      ),
    )
    .returning({ id: memberCredentials.id })
  if (revoked.length > 0) {
    await recordAccessEvent(db, { projectId: input.projectId, kind: 'credential_revoked', actor: input.actor, subjectMemberId: input.memberId })
  }
}

export interface FoundCredential {
  projectId: string
  memberId: string
  version: number
}

/**
 * Resolves what was typed to a working credential, or null. Wrong, revoked, or belonging to someone who has left all
 * look the same to the caller, so the answer reveals nothing about who exists.
 */
export async function findCredentialByCode(db: Database, typed: string): Promise<FoundCredential | null> {
  const canonical = normalizeOneTimeSecret(typed)
  if (!canonical) return null
  const hash = hashPersonalCode(canonical)
  const [row] = await db
    .select({
      projectId: memberCredentials.projectId,
      memberId: memberCredentials.memberId,
      version: memberCredentials.version,
      codeHash: memberCredentials.codeHash,
      revokedAt: memberCredentials.revokedAt,
      active: members.isActive,
    })
    .from(memberCredentials)
    .innerJoin(members, and(eq(members.id, memberCredentials.memberId), eq(members.projectId, memberCredentials.projectId)))
    .where(eq(memberCredentials.codeHash, hash))
  if (!row || !hashesMatch(row.codeHash, hash) || row.revokedAt || !row.active) return null
  return { projectId: row.projectId, memberId: row.memberId, version: row.version }
}

/** Who currently has a working code (for the organiser's member list). Never anything about the code itself. */
export async function membersWithAccess(db: Database, projectId: string, memberIds?: readonly string[]): Promise<Set<string>> {
  if (memberIds && memberIds.length === 0) return new Set()
  const rows = await db
    .select({ memberId: memberCredentials.memberId })
    .from(memberCredentials)
    .where(
      and(
        eq(memberCredentials.projectId, projectId),
        isNull(memberCredentials.revokedAt),
        memberIds ? inArray(memberCredentials.memberId, [...memberIds]) : undefined,
      ),
    )
  return new Set(rows.map((row) => row.memberId))
}

export async function touchCredential(db: Database, projectId: string, memberId: string): Promise<void> {
  await db
    .update(memberCredentials)
    .set({ lastUsedAt: sql`now()` })
    .where(and(eq(memberCredentials.projectId, projectId), eq(memberCredentials.memberId, memberId)))
}

/** Does this member have a working personal access code right now? (A recipient who cannot sign in cannot accept anything.) */
export async function memberHasAccess(db: Database, projectId: string, memberId: string): Promise<boolean> {
  return (await membersWithAccess(db, projectId, [memberId])).has(memberId)
}
