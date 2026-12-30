import { enrollConfirmSchema, enrollmentUpdateSchema, enrollSchema } from '../../shared/schemas.js'
import type { EnrollResponse } from '../../shared/types.js'
import { withProject } from '../auth.js'
import { json, noContent, readJson, type Handler } from '../http.js'
import { requireOwnerActor, requireOwnerProof } from '../ownership/guard.js'
import { toProjectDto } from '../projects/service.js'
import { buildSessionCookie, readWallet, withCollabo, withoutExpired } from '../security/session.js'
import { confirmEnrollment, enroll, getEnrollment, getPublicEnrollment, updateEnrollment } from './service.js'

/** GET /api/enroll/:token (public): what the link may show anyone. */
export const getPublicEnrollmentHandler: Handler = async ({ request, db, params }) =>
  json(await getPublicEnrollment(db, request, params.token ?? ''))

/**
 * POST /api/enroll/:token (public): join. A first join answers 201, a retry of the same sign-up answers 200 with the
 * same member. The response signs the browser in as the new member (Managed: as that member, with their personal
 * code, which is in this response and nowhere else; Collaborative: into the Collabo like the shared code would).
 */
export const enrollHandler: Handler = async ({ request, db, params }) => {
  const input = await readJson(request, enrollSchema)
  const result = await enroll(db, request, params.token ?? '', input)

  const scope =
    result.credentialVersion === null ? undefined : { memberId: result.member.id, credentialVersion: result.credentialVersion }
  const cookies = result.signedIn
    ? [buildSessionCookie(withCollabo(withoutExpired(readWallet(request)), result.project.id, result.project.sessionVersion, undefined, scope), request)]
    : []
  const body: EnrollResponse = {
    project: toProjectDto(result.project, result.viewer),
    member: result.member,
    credential: result.code ? { code: result.code } : null,
    credentialUnavailable: result.credentialUnavailable,
  }
  return json(body, { status: result.created ? 201 : 200, cookies })
}

/** POST /api/enroll/:token/confirm (public): "I saved my code". Erases the short-lived sealed copy. */
export const confirmEnrollHandler: Handler = async ({ request, db, params }) => {
  const input = await readJson(request, enrollConfirmSchema)
  await confirmEnrollment(db, params.token ?? '', input)
  return noContent()
}

/** GET /api/project/enrollment: the owner's view, including the link. Only the owner may read it. */
export const getOwnerEnrollmentHandler = withProject(async (ctx, session) => {
  await requireOwnerActor(ctx, session)
  return json({ enrollment: await getEnrollment(ctx.db, session.projectId, { includeToken: true }) })
})

/** PUT /api/project/enrollment: open, close, switch off, replace the link, set the limit and the public words. Needs a fresh owner proof. */
export const updateOwnerEnrollmentHandler = withProject(async (ctx, session) => {
  const { actor, claims } = await requireOwnerProof(ctx, session, 'enrollment.configure')
  const update = await readJson(ctx.request, enrollmentUpdateSchema)
  const enrollment = await updateEnrollment(ctx.db, { projectId: session.projectId, actor, claims, update, includeToken: true })
  return json({ enrollment })
})
