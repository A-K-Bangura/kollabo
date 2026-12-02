import { startVerificationSchema, verifyCodeSchema } from '../../shared/schemas.js'
import { requireActor, withProject, type ProjectSession } from '../auth.js'
import { ApiError } from '../errors.js'
import { assertStrictOrigin, json, readJson, type RequestContext } from '../http.js'
import {
  optOut,
  resendCode,
  startRemoval,
  startVerification,
  statusFor,
  verifyCode,
  type ContactActor,
} from './service.js'

/**
 * The member acting on this request, as a contact owner. This is the selected name, which proves
 * nothing about who is typing: every rule in the service is designed so that nothing here lets
 * someone who merely picked a name take over, or even learn, another person's number.
 */
async function contactActor(ctx: RequestContext, session: ProjectSession): Promise<ContactActor> {
  const actor = await requireActor(ctx, session)
  if (actor.type !== 'member') throw new ApiError('MEMBER_REQUIRED')
  return { projectId: session.projectId, memberId: actor.memberId, name: actor.name }
}

/** GET /api/me/whatsapp: where this person's WhatsApp setup stands (never the number itself). */
export const getWhatsappHandler = withProject(async (ctx, session) => {
  const actor = await contactActor(ctx, session)
  return json({ whatsapp: await statusFor(ctx.db, actor.projectId, actor.memberId) })
})

/** POST /api/me/whatsapp/start-verification: send a code to a number (see the service for which number, and why). */
export const startVerificationHandler = withProject(async (ctx, session) => {
  assertStrictOrigin(ctx.request)
  const actor = await contactActor(ctx, session)
  const { phone } = await readJson(ctx.request, startVerificationSchema)
  return json({ verification: await startVerification(ctx.db, ctx.request, { actor, phone }) })
})

/** POST /api/me/whatsapp/verify: enter the code (and tick the box, when it turns messages on). */
export const verifyHandler = withProject(async (ctx, session) => {
  assertStrictOrigin(ctx.request)
  const actor = await contactActor(ctx, session)
  const { code, consent } = await readJson(ctx.request, verifyCodeSchema)
  const result = await verifyCode(ctx.db, ctx.request, { actor, code, consent: consent === true })
  return json({
    ...(result.done ? {} : { verification: result.next }),
    whatsapp: await statusFor(ctx.db, actor.projectId, actor.memberId),
  })
})

/** POST /api/me/whatsapp/resend: a new code for the open check. */
export const resendHandler = withProject(async (ctx, session) => {
  assertStrictOrigin(ctx.request)
  const actor = await contactActor(ctx, session)
  return json({ verification: await resendCode(ctx.db, ctx.request, actor) })
})

/** POST /api/me/whatsapp/start-removal: a code to the number on file, to confirm its removal. */
export const startRemovalHandler = withProject(async (ctx, session) => {
  assertStrictOrigin(ctx.request)
  const actor = await contactActor(ctx, session)
  return json({ verification: await startRemoval(ctx.db, ctx.request, actor) })
})

/** POST /api/me/whatsapp/opt-out: stop messages now. Needs no code, because it can only ever stop things. */
export const optOutHandler = withProject(async (ctx, session) => {
  assertStrictOrigin(ctx.request)
  const actor = await contactActor(ctx, session)
  await optOut(ctx.db, actor)
  return json({ whatsapp: await statusFor(ctx.db, actor.projectId, actor.memberId) })
})
