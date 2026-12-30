import { eq, inArray } from 'drizzle-orm'
import { createProjectSchema, createSessionSchema, switchCollaboSchema } from '../../shared/schemas.js'
import type { CollabosResponse, CreateProjectResponse } from '../../shared/types.js'
import { entryState, sessionEnded, verifyManagedEntry, viewerOf, withProject } from '../auth.js'
import { projects } from '../db/schema.js'
import { ApiError } from '../errors.js'
import { json, noContent, parseId, readJson, type Handler } from '../http.js'
import {
  ACCESS_CODE_POLICY,
  assertWithinLimit,
  CREATE_PROJECT_POLICY,
  consumeAttempt,
  recordAttempt,
} from '../security/rate-limit.js'
import {
  buildSessionCookie,
  emptyWallet,
  readSessionCookie,
  readWallet,
  verifyWallet,
  withActive,
  withCollabo,
  withoutCollabo,
  withoutExpired,
  type Wallet,
} from '../security/session.js'
import { findCredentialByCode, touchCredential } from '../managed/credentials.js'
import { COLLABORATOR, createProject, findProjectByCode, regenerateAccessCode, toProjectDto } from './service.js'

/** POST /api/projects: create a Collabo and sign its creator in. */
export const createProjectHandler: Handler = async ({ request, db }) => {
  const input = await readJson(request, createProjectSchema)
  await consumeAttempt(db, CREATE_PROJECT_POLICY, request)

  const { sessionVersion, creatorCredentialVersion, ...created } = await createProject(db, input)
  // Creating a Collabo adds it to the ones this browser is already in, and opens it. A Managed one opens as its
  // creator, signed in with the personal access code just issued.
  const scope =
    creatorCredentialVersion === null
      ? undefined
      : { memberId: created.creatorMemberId, credentialVersion: creatorCredentialVersion }
  const wallet = withCollabo(withoutExpired(readWallet(request)), created.project.id, sessionVersion, undefined, scope)
  const body: CreateProjectResponse = created
  return json(body, { status: 201, cookies: [buildSessionCookie(wallet, request)] })
}

/**
 * POST /api/session: exchange a code for a session scoped to one project. A Collaborative Collabo's shared code
 * opens it for whoever holds it (they then say who they are). A Managed member's personal access code opens it as
 * THAT member, and nobody else. The two are told apart by shape, and every failure answers the same.
 */
export const createSessionHandler: Handler = async ({ request, db }) => {
  const { code: typed } = await readJson(request, createSessionSchema)
  await assertWithinLimit(db, ACCESS_CODE_POLICY, request)

  if (typed.kind === 'personal') {
    const found = await findCredentialByCode(db, typed.code)
    const project = found ? await db.query.projects.findFirst({ where: eq(projects.id, found.projectId) }) : undefined
    if (!found || !project || project.status === 'deleted' || project.mode !== 'managed') {
      await recordAttempt(db, ACCESS_CODE_POLICY, request)
      throw new ApiError('INVALID_CODE')
    }
    if (project.status === 'suspended') throw new ApiError('PROJECT_SUSPENDED')

    await touchCredential(db, project.id, found.memberId)
    const wallet = withCollabo(withoutExpired(readWallet(request)), project.id, project.sessionVersion, undefined, {
      memberId: found.memberId,
      credentialVersion: found.version,
    })
    const owner = project.ownerMemberId === found.memberId
    const viewer = { memberId: found.memberId, role: owner ? ('owner' as const) : ('participant' as const), canManage: owner }
    return json({ project: toProjectDto(project, viewer) }, { cookies: [buildSessionCookie(wallet, request)] })
  }

  const project = await findProjectByCode(db, typed.code)
  // A deleted project is indistinguishable from a wrong code. A suspended one is refused
  // plainly: the person already holds a valid code, so there is nothing to protect.
  if (!project || project.status === 'deleted') {
    await recordAttempt(db, ACCESS_CODE_POLICY, request)
    throw new ApiError('INVALID_CODE')
  }
  if (project.status === 'suspended') throw new ApiError('PROJECT_SUSPENDED')

  // Entering a code adds the Collabo to the ones this browser is already in (or refreshes it
  // if it is there, which is how a new code after a regeneration gets back in), and opens it.
  const wallet = withCollabo(withoutExpired(readWallet(request)), project.id, project.sessionVersion)
  return json({ project: toProjectDto(project, COLLABORATOR) }, { cookies: [buildSessionCookie(wallet, request)] })
}

/**
 * DELETE /api/session: leave the Collabo this browser is in (always succeeds, even without a
 * session). Other Collabos this browser has joined stay available to switch to.
 */
export const deleteSessionHandler: Handler = async ({ request }) => {
  const wallet = readWallet(request)
  const remaining = wallet.active ? withoutCollabo(wallet, wallet.active) : wallet
  return noContent({ cookies: [buildSessionCookie(remaining, request)] })
}

/** Loads the wallet for a request, treating a forged or damaged cookie as "nothing" (and asking the browser to drop it). */
function walletOrNothing(request: Request): { wallet: Wallet; damaged: boolean } {
  const token = readSessionCookie(request)
  if (!token) return { wallet: emptyWallet(), damaged: false }
  const wallet = verifyWallet(token)
  return wallet ? { wallet, damaged: false } : { wallet: emptyWallet(), damaged: true }
}

/**
 * GET /api/session: the Collabos this browser has joined, most recently used first. It names
 * only what the browser's own signed cookie already holds, and never includes a code. Entries
 * that no longer work (code regenerated, Collabo deleted, expired) are dropped from the cookie
 * as they are noticed; suspended ones are kept and shown as such. Having no cookie is a normal
 * answer (an empty list), not an error, because the front door asks this before anyone signs in.
 */
export const listCollabosHandler: Handler = async ({ request, db }) => {
  const { wallet, damaged } = walletOrNothing(request)
  const unexpired = withoutExpired(wallet)

  const ids = unexpired.entries.map((entry) => entry.projectId)
  const rows = ids.length
    ? await db
        .select({
          id: projects.id,
          name: projects.name,
          status: projects.status,
          sessionVersion: projects.sessionVersion,
          mode: projects.mode,
        })
        .from(projects)
        .where(inArray(projects.id, ids))
    : []
  const byId = new Map(rows.map((row) => [row.id, row]))

  const kept = []
  const collabos: CollabosResponse['collabos'] = []
  for (const entry of unexpired.entries) {
    const project = byId.get(entry.projectId)
    const state = entryState(entry, project)
    if (state === 'ended' || !project) continue
    // A Managed entry is only alive while the personal access code behind it is.
    if (project.mode === 'managed' && !(await verifyManagedEntry(db, project.id, entry))) continue
    kept.push(entry)
    collabos.push({ id: project.id, name: project.name, status: state === 'suspended' ? 'suspended' : 'active' })
  }
  const active = kept.some((entry) => entry.projectId === unexpired.active) ? unexpired.active : null
  const cleaned: Wallet = { active, entries: kept }

  const changed = damaged || kept.length !== wallet.entries.length || active !== wallet.active
  const body: CollabosResponse = { activeProjectId: active, collabos }
  return json(body, { cookies: changed ? [buildSessionCookie(cleaned, request)] : [] })
}

/**
 * POST /api/session/switch: open another Collabo this browser has already joined, without
 * its code. The Collabo must be in the browser's own signed cookie, so this can never be used
 * to reach one it never entered a code for (an id that is not in the cookie is simply "not
 * found", whether or not such a Collabo exists). It does not extend the 30 days.
 */
export const switchCollaboHandler: Handler = async ({ request, db }) => {
  const { projectId } = await readJson(request, switchCollaboSchema)
  const { wallet, damaged } = walletOrNothing(request)
  if (damaged) throw sessionEnded(request, null)

  const entry = wallet.entries.find((candidate) => candidate.projectId === projectId)
  if (!entry) throw new ApiError('PROJECT_NOT_FOUND')

  const project = await db.query.projects.findFirst({
    where: (table, { eq }) => eq(table.id, projectId),
    columns: {
      id: true,
      name: true,
      createdAt: true,
      sessionVersion: true,
      status: true,
      ownerMemberId: true,
      ownershipState: true,
      mode: true,
    },
  })
  if (entryState(entry, project) === 'ended' || !project) throw sessionEnded(request, wallet, projectId)
  let viewer = COLLABORATOR
  if (project.mode === 'managed') {
    const member = await verifyManagedEntry(db, project.id, entry)
    if (!member) throw sessionEnded(request, wallet, projectId)
    const owner = project.ownerMemberId === member.id
    viewer = { memberId: member.id, role: owner ? 'owner' : 'participant', canManage: owner }
  }

  // A suspended Collabo can be switched to (the next request shows its paused notice).
  return json({ project: toProjectDto(project, viewer) }, { cookies: [buildSessionCookie(withActive(wallet, projectId), request)] })
}

/** DELETE /api/session/:projectId: forget one Collabo on this browser (idempotent). Its code still works to rejoin. */
export const forgetCollaboHandler: Handler = async ({ request, params }) => {
  const projectId = parseId(params.projectId)
  const { wallet } = walletOrNothing(request)
  return noContent({ cookies: [buildSessionCookie(withoutCollabo(wallet, projectId), request)] })
}

/** GET /api/project: the Collabo this session belongs to. */
export const getProjectHandler = withProject(async (_ctx, session) =>
  json({
    project: toProjectDto(
      {
        id: session.projectId,
        name: session.projectName,
        createdAt: session.projectCreatedAt,
        ownerMemberId: session.ownerMemberId,
        ownershipState: session.ownershipState,
        mode: session.mode,
      },
      viewerOf(session),
    ),
  }),
)

/**
 * POST /api/project/regenerate-code: new code, old code dead, every older session
 * invalid. The caller's own cookie is re-issued so they can copy the new code
 * without being signed out of the screen they are looking at.
 */
export const regenerateCodeHandler = withProject(async ({ request, db }, session) => {
  // There is no shared code in a Managed Collabo; the organiser resets individual codes instead.
  if (session.mode === 'managed') {
    throw new ApiError('PROJECT_STATE_INVALID', { message: 'A Managed Collabo has no shared code. Reset a member’s personal code instead.' })
  }
  const { accessCode, sessionVersion } = await regenerateAccessCode(db, session.projectId)
  // This browser keeps working (with the new version); every other session for this Collabo ends.
  const wallet = withCollabo(withoutExpired(readWallet(request)), session.projectId, sessionVersion)
  return json({ accessCode }, { cookies: [buildSessionCookie(wallet, request)] })
})
