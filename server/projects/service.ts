import { randomBytes } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { CreateProjectResponse, CredentialIssueDto, ProjectDto, ViewerDto } from '../../shared/types.js'
import type { createProjectSchema } from '../../shared/schemas.js'
import type { Database } from '../db/client.js'
import { memberCredentials, members, projectOwnerCredentials, projects } from '../db/schema.js'
import { ApiError, pgErrorCode, UNIQUE_VIOLATION } from '../errors.js'
import { issueCredential } from '../managed/credentials.js'
import { toMemberDto } from '../members/service.js'
import { recordOwnership } from '../ownership/history.js'
import { digestsMatch, generateAccessCode, hashAccessCode } from '../security/codes.js'
import { hashSecret } from '../security/secret-hash.js'

/** What a Collaborative visitor is: nothing about them is verified, and they can do what Collaborative members always could. */
export const COLLABORATOR: ViewerDto = { memberId: null, role: 'collaborator', canManage: true }

export function toProjectDto(
  project: {
    id: string
    name: string
    createdAt: Date
    ownerMemberId: string | null
    ownershipState: ProjectDto['ownershipState']
    mode: ProjectDto['mode']
  },
  viewer: ViewerDto,
): ProjectDto {
  return {
    id: project.id,
    name: project.name,
    createdAt: project.createdAt.toISOString(),
    ownerMemberId: project.ownerMemberId,
    ownershipState: project.ownershipState,
    mode: project.mode,
    viewer,
  }
}

/** Names that differ only by case or spacing are the same person. First spelling wins. */
function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>()
  return names.filter((name) => {
    const key = name.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const CODE_ATTEMPTS = 3

export interface CreatedProject extends CreateProjectResponse {
  sessionVersion: number
  /** Managed: the creator's credential epoch, for the session cookie. */
  creatorCredentialVersion: number | null
}

export async function createProject(
  db: Database,
  input: z.output<typeof createProjectSchema>,
): Promise<CreatedProject> {
  const names = uniqueNames([input.creatorName, ...input.memberNames])
  // Hashed before the transaction: it is deliberately slow and must not hold a connection's locks.
  const credentialHash = await hashSecret(input.ownerSecret)

  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    // A Managed Collabo has no shared code. The column cannot be empty, so it gets a random value that is thrown
    // away at once: nobody ever sees it, and findProjectByCode refuses Managed projects anyway.
    const managed = input.mode === 'managed'
    const accessCode = managed ? randomBytes(18).toString('base64url') : generateAccessCode()
    try {
      return await db.transaction(async (tx) => {
        const [project] = await tx
          .insert(projects)
          .values({ name: input.name, accessCodeHash: hashAccessCode(accessCode), mode: input.mode })
          .returning()
        if (!project) throw new Error('Project insert returned no row')

        // now() is identical for every row of one transaction, so stamp each
        // member 1ms apart to keep the order the names were entered in.
        const firstStamp = Date.now()
        const rows = await tx
          .insert(members)
          .values(
            names.map((name, index) => ({
              projectId: project.id,
              name,
              createdAt: new Date(firstStamp + index),
            })),
          )
          .returning()
        const ordered = names.flatMap((name) => rows.filter((row) => row.name === name))
        const creator = ordered[0]
        if (!creator) throw new Error('Creator insert returned no row')

        // The creator is the owner, with their secret, in this same transaction: a Collabo
        // either exists fully initialised or does not exist at all.
        await tx
          .update(projects)
          .set({ ownerMemberId: creator.id, ownershipState: 'established' })
          .where(eq(projects.id, project.id))
        await tx.insert(projectOwnerCredentials).values({
          projectId: project.id,
          memberId: creator.id,
          credentialHash,
          setAtVersion: project.ownerCredentialVersion,
        })
        await recordOwnership(tx, {
          projectId: project.id,
          event: 'created',
          to: { memberId: creator.id, name: creator.name },
          actor: { type: 'member', memberId: creator.id, name: creator.name },
        })

        // Managed: everyone listed gets their own personal access code, creator first, shown once to the creator.
        const credentials: CredentialIssueDto[] = []
        if (managed) {
          for (const member of ordered) {
            const code = await issueCredential(tx, {
              projectId: project.id,
              memberId: member.id,
              actor: { type: 'member', memberId: creator.id, name: creator.name },
              kind: 'credential_issued',
            })
            credentials.push({ memberId: member.id, name: member.name, code })
          }
        }
        const creatorCredentialVersion = managed
          ? ((
              await tx
                .select({ version: memberCredentials.version })
                .from(memberCredentials)
                .where(eq(memberCredentials.memberId, creator.id))
            )[0]?.version ?? null)
          : null

        const viewer: ViewerDto = managed ? { memberId: creator.id, role: 'owner', canManage: true } : COLLABORATOR
        return {
          project: toProjectDto({ ...project, ownerMemberId: creator.id, ownershipState: 'established' }, viewer),
          members: ordered.map((member) => toMemberDto(member, creator.id)),
          creatorMemberId: creator.id,
          accessCode: managed ? null : accessCode,
          ...(managed ? { credentials } : {}),
          sessionVersion: project.sessionVersion,
          creatorCredentialVersion,
        }
      })
    } catch (error) {
      // A hash collision on a random 59-bit code is vanishingly unlikely; just draw again.
      if (pgErrorCode(error) === UNIQUE_VIOLATION && attempt < CODE_ATTEMPTS - 1) continue
      throw error
    }
  }
  throw new Error('Unreachable: access code allocation loop exited')
}

/** Resolves a canonical access code to its project, or null when nothing matches. */
export async function findProjectByCode(db: Database, code: string) {
  const hash = hashAccessCode(code)
  const project = await db.query.projects.findFirst({ where: eq(projects.accessCodeHash, hash) })
  // A Managed Collabo has no shared code to enter: its people sign in with their own.
  return project && project.mode === 'collaborative' && digestsMatch(project.accessCodeHash, hash) ? project : null
}

/**
 * Replaces the access code and bumps the session version, which invalidates
 * every session cookie issued before this moment (including the old code's).
 */
export async function regenerateAccessCode(
  db: Database,
  projectId: string,
): Promise<{ accessCode: string; sessionVersion: number }> {
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    const accessCode = generateAccessCode()
    try {
      // Inside its own (nested) transaction so a hash collision can be retried even when
      // the caller is already in a transaction, where a failed statement would poison it.
      return await db.transaction(async (tx) => {
        const [row] = await tx
          .update(projects)
          .set({
            accessCodeHash: hashAccessCode(accessCode),
            sessionVersion: sql`${projects.sessionVersion} + 1`,
            updatedAt: sql`now()`,
          })
          .where(eq(projects.id, projectId))
          .returning({ sessionVersion: projects.sessionVersion })
        if (!row) throw new ApiError('PROJECT_NOT_FOUND')
        return { accessCode, sessionVersion: row.sessionVersion }
      })
    } catch (error) {
      if (pgErrorCode(error) === UNIQUE_VIOLATION && attempt < CODE_ATTEMPTS - 1) continue
      throw error
    }
  }
  throw new Error('Unreachable: access code allocation loop exited')
}
