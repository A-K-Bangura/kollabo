import { describe, expect, it } from 'vitest'
import { ZiphClient } from './client.js'
import { buildWhatsappText, MAX_TEXT_BYTES, PayloadError } from './payload.js'
import type { SendOutcome } from './types.js'

/**
 * Contract tests against the responses documented in docs/ziph-api-reference.md (API v1.0.0).
 * Nothing here talks to the real service: `fetch` is a script of what the reference says Ziph
 * answers. They prove Collabo reads each documented answer correctly; they do NOT prove the live
 * service behaves as documented (that needs a real key and a consenting recipient).
 */

const ID = '9d52013b-d480-4faf-8e3d-1f549b14437c'
const CHANNEL = 'b5778c6d-f126-471c-9ef2-c735630fa4a1'
const KEY = 'zk_test_0123456789abcdef'
const META = { request_id: 'req-123', timestamp: '2026-11-19T10:00:02Z' }

const message = (status: string, extra: Record<string, unknown> = {}) => ({
  id: ID,
  channel_id: CHANNEL,
  channel_type: 'whatsapp',
  recipient_masked: '+232*****456',
  status,
  provider_message_id: status === 'processing' ? null : 'PROVIDER-1',
  failure_code: null,
  created_at: '2026-11-19T10:00:00Z',
  updated_at: '2026-11-19T10:00:01Z',
  ...extra,
})

const ok = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ data, meta: META }), { status, headers: { 'content-type': 'application/json', ...headers } })
const fail = (status: number, code: string, message = 'Safe display text.', headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ data: null, error: { code, message }, meta: META }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

interface Seen {
  url: string
  init: RequestInit
}
function clientAnswering(answer: Response | Error | (() => Response | Error), seen: Seen[] = []) {
  const fetchStub: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), init: init ?? {} })
    const value = typeof answer === 'function' ? answer() : answer
    if (value instanceof Error) throw value
    return value
  }
  return new ZiphClient({ apiKey: KEY, baseUrl: 'https://api.ziph.test/', fetch: fetchStub })
}

const BODY = JSON.stringify({ channel_type: 'whatsapp', to: '+23276123456', text: 'Collabo: You have a new task.' })
const send = (client: ZiphClient) => client.send({ idempotencyKey: 'collabo-notification-1', body: BODY })

describe('what Collabo sends', () => {
  it('posts the frozen body, byte for byte, with the documented headers and nothing extra', async () => {
    const seen: Seen[] = []
    await send(clientAnswering(ok(201, message('accepted')), seen))

    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://api.ziph.test/v1/messages')
    expect(seen[0]!.init.method).toBe('POST')
    expect(seen[0]!.init.body).toBe(BODY)
    const headers = seen[0]!.init.headers as Record<string, string>
    expect(headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      'idempotency-key': 'collabo-notification-1',
    })
    // Provider calls never follow redirects (a redirect could carry the key elsewhere) and are time-limited.
    expect(seen[0]!.init.redirect).toBe('error')
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal)
    expect(String(seen[0]!.init.body)).not.toContain(KEY)
  })

  it('reads a status with a plain GET carrying only the key', async () => {
    const seen: Seen[] = []
    await clientAnswering(ok(200, { ...message('accepted'), events: [] }), seen).getStatus(ID)
    expect(seen[0]!.url).toBe(`https://api.ziph.test/v1/messages/${ID}`)
    expect(seen[0]!.init.method).toBe('GET')
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`)
    expect((seen[0]!.init.headers as Record<string, string>)['idempotency-key']).toBeUndefined()
  })
})

describe('successful answers (and why none of them mean delivered)', () => {
  it('201: a new message accepted for sending', async () => {
    const outcome = await send(clientAnswering(ok(201, message('accepted'))))
    expect(outcome).toEqual({
      kind: 'accepted',
      http: 201,
      providerId: ID,
      providerStatus: 'accepted',
      failureCode: null,
      recipientMasked: '+232*****456',
      requestId: 'req-123',
    })
  })

  it('200: this key was used before, so reconcile with the status it reports instead of treating it as new', async () => {
    const delivered = await send(clientAnswering(ok(200, message('delivered'))))
    expect(delivered).toMatchObject({ kind: 'accepted', http: 200, providerStatus: 'delivered' })
    const failed = await send(clientAnswering(ok(200, message('failed', { failure_code: 'RECIPIENT_NOT_ON_WHATSAPP' }))))
    expect(failed).toMatchObject({ kind: 'accepted', http: 200, providerStatus: 'failed', failureCode: 'RECIPIENT_NOT_ON_WHATSAPP' })
  })

  it('202: still processing, with no provider reference yet', async () => {
    expect(await send(clientAnswering(ok(202, message('processing'))))).toMatchObject({
      kind: 'accepted',
      http: 202,
      providerStatus: 'processing',
    })
  })

  it('keeps an undocumented status as "unknown" instead of guessing', async () => {
    expect(await send(clientAnswering(ok(201, message('teleported'))))).toMatchObject({ providerStatus: 'unknown' })
  })

  it('distrusts a success it cannot track: retry with the same key, never a new message', async () => {
    const outcome = await send(clientAnswering(ok(201, { not: 'a message' })))
    expect(outcome).toMatchObject({ kind: 'retry', code: 'MALFORMED_RESPONSE', uncertain: true })
  })
})

describe('every documented failure maps to one decision (by code, never by wording)', () => {
  const cases: Array<[string, number, string, Partial<SendOutcome>]> = [
    ['400 validation', 400, 'VALIDATION_ERROR', { kind: 'rejected', reason: 'validation' }],
    ['401 bad key', 401, 'AUTH_REQUIRED', { kind: 'paused', health: 'auth_failed' }],
    ['402 plan', 402, 'PLAN_EXPIRED', { kind: 'paused', health: 'plan_expired' }],
    ['404 channel/resource', 404, 'NOT_FOUND', { kind: 'paused', health: 'misconfigured' }],
    ['409 channel disconnected', 409, 'CHANNEL_DISCONNECTED', { kind: 'paused', health: 'channel_disconnected' }],
    ['409 idempotency conflict', 409, 'IDEMPOTENCY_CONFLICT', { kind: 'conflict' }],
    ['422 provider rejected', 422, 'PROVIDER_REJECTED', { kind: 'rejected', reason: 'provider' }],
    ['422 channel mismatch', 422, 'CHANNEL_TYPE_MISMATCH', { kind: 'rejected', reason: 'capability' }],
    ['429 quota', 429, 'MESSAGE_QUOTA_EXCEEDED', { kind: 'paused', health: 'quota_exhausted' }],
    ['429 rate limited', 429, 'RATE_LIMITED', { kind: 'retry', uncertain: false }],
    ['500 internal', 500, 'INTERNAL_SERVER_ERROR', { kind: 'retry', uncertain: true }],
    ['502 outcome unknown', 502, 'SEND_OUTCOME_UNKNOWN', { kind: 'retry', uncertain: true }],
    ['503 unavailable', 503, 'SERVICE_UNAVAILABLE', { kind: 'retry', uncertain: false }],
    ['503 provider unavailable', 503, 'PROVIDER_UNAVAILABLE', { kind: 'retry', uncertain: false }],
    ['503 channel type unavailable', 503, 'CHANNEL_TYPE_UNAVAILABLE', { kind: 'retry', uncertain: false }],
    ['504 timeout before dispatch', 504, 'PROVIDER_TIMEOUT', { kind: 'retry', uncertain: false }],
  ]

  it.each(cases)('%s', async (_name, status, code, expected) => {
    const outcome = await send(clientAnswering(fail(status, code)))
    expect(outcome).toMatchObject({ ...expected, http: status, code, requestId: 'req-123' })
  })

  it('ignores the message wording completely', async () => {
    // A message that sounds like a billing problem, on a code that is a payload problem.
    const outcome = await send(clientAnswering(fail(400, 'VALIDATION_ERROR', 'Your plan has expired, please renew')))
    expect(outcome).toMatchObject({ kind: 'rejected', reason: 'validation' })
    // And the reverse: a calm message on a code that must stop all sending.
    const stop = await send(clientAnswering(fail(402, 'PLAN_EXPIRED', 'Everything is fine')))
    expect(stop).toMatchObject({ kind: 'paused', health: 'plan_expired' })
  })

  it('uses the Retry-After the provider gives (capped), and treats an unknown answer as uncertain', async () => {
    expect(await send(clientAnswering(fail(429, 'RATE_LIMITED', 'Slow down', { 'retry-after': '30' })))).toMatchObject({ retryAfterSeconds: 30 })
    expect(await send(clientAnswering(fail(429, 'RATE_LIMITED', 'Slow down', { 'retry-after': '999999' })))).toMatchObject({ retryAfterSeconds: 900 })
    const teapot = await send(clientAnswering(fail(418, 'SOMETHING_NEW')))
    expect(teapot).toMatchObject({ kind: 'retry', uncertain: true, code: 'SOMETHING_NEW' })
  })

  it('copes with a failure that has no JSON body at all', async () => {
    const html = new Response('<html>Bad gateway</html>', { status: 502 })
    expect(await send(clientAnswering(html))).toMatchObject({ kind: 'retry', uncertain: true, code: 'HTTP_502' })
    expect(await send(clientAnswering(new Response('', { status: 401 })))).toMatchObject({ kind: 'paused', health: 'auth_failed' })
  })

  it('treats a network failure or timeout as uncertain: the message may have been accepted', async () => {
    const outcome = await send(clientAnswering(new TypeError('fetch failed')))
    expect(outcome).toEqual({ kind: 'retry', http: null, code: 'NETWORK_ERROR', uncertain: true, retryAfterSeconds: null, requestId: null })
  })

  it('never puts the key, the body or a number in an outcome', async () => {
    const outcomes = await Promise.all(
      [fail(500, 'INTERNAL_SERVER_ERROR'), fail(402, 'PLAN_EXPIRED'), ok(201, message('accepted'))].map((answer) => send(clientAnswering(answer))),
    )
    const dump = JSON.stringify(outcomes)
    expect(dump).not.toContain(KEY)
    expect(dump).not.toContain('+23276123456')
    expect(dump).not.toContain('new task')
  })
})

describe('status checks', () => {
  it('reads the status and its history, oldest first', async () => {
    const detail = {
      ...message('delivered'),
      events: [
        { id: 'e1', status: 'processing', failure_code: null, occurred_at: '2026-11-19T10:00:00Z' },
        { id: 'e2', status: 'accepted', failure_code: null, occurred_at: '2026-11-19T10:00:01Z' },
        { id: 'e3', status: 'delivered', failure_code: null, occurred_at: '2026-11-19T10:00:09Z' },
      ],
    }
    const outcome = await clientAnswering(ok(200, detail)).getStatus(ID)
    expect(outcome).toMatchObject({ kind: 'status', providerStatus: 'delivered', requestId: 'req-123' })
    expect(outcome.kind === 'status' && outcome.events.map((event) => event.status)).toEqual(['processing', 'accepted', 'delivered'])
  })

  it('distinguishes unknown message, bad credentials and temporary trouble', async () => {
    expect(await clientAnswering(fail(404, 'NOT_FOUND')).getStatus(ID)).toMatchObject({ kind: 'not_found' })
    expect(await clientAnswering(fail(401, 'AUTH_REQUIRED')).getStatus(ID)).toMatchObject({ kind: 'paused', health: 'auth_failed' })
    expect(await clientAnswering(fail(500, 'INTERNAL_SERVER_ERROR')).getStatus(ID)).toMatchObject({ kind: 'retry' })
    expect(await clientAnswering(new Error('boom')).getStatus(ID)).toMatchObject({ kind: 'retry', code: 'NETWORK_ERROR' })
  })

  it('escapes the id it puts in the URL', async () => {
    const seen: Seen[] = []
    await clientAnswering(fail(404, 'NOT_FOUND'), seen).getStatus('../../admin?x=1')
    expect(seen[0]!.url).toBe('https://api.ziph.test/v1/messages/..%2F..%2Fadmin%3Fx%3D1')
  })
})

describe('the only body Collabo ever sends', () => {
  it('is WhatsApp text with a fixed key order, and identical every time for identical input', () => {
    const first = buildWhatsappText({ to: '+232 76 123 456', text: '  Hello  ', channelId: CHANNEL })
    const second = buildWhatsappText({ to: '+23276123456', text: 'Hello', channelId: CHANNEL })
    expect(first.body).toBe(second.body)
    expect(first.body).toBe(`{"channel_type":"whatsapp","to":"+23276123456","text":"Hello","channel_id":"${CHANNEL}"}`)
    expect(Object.keys(JSON.parse(first.body))).toEqual(['channel_type', 'to', 'text', 'channel_id'])
  })

  it('omits the channel when none is configured, and never adds image, actions or menu', () => {
    const { payload } = buildWhatsappText({ to: '+23276123456', text: 'Hi' })
    expect(payload).toEqual({ channel_type: 'whatsapp', to: '+23276123456', text: 'Hi' })
    for (const forbidden of ['image', 'actions', 'menu']) expect(payload).not.toHaveProperty(forbidden)
  })

  it('refuses what the provider would refuse, before it is ever queued', () => {
    expect(() => buildWhatsappText({ to: '076123456', text: 'Hi' })).toThrow(PayloadError)
    expect(() => buildWhatsappText({ to: '+23276123456', text: '   ' })).toThrow(/empty/)
    expect(() => buildWhatsappText({ to: '+23276123456', text: 'Hi\u0000there' })).toThrow(/control/)
    expect(() => buildWhatsappText({ to: '+23276123456', text: 'a'.repeat(MAX_TEXT_BYTES) })).not.toThrow()
    expect(() => buildWhatsappText({ to: '+23276123456', text: 'a'.repeat(MAX_TEXT_BYTES + 1) })).toThrow(/limit/)
  })

  it('counts bytes, not characters', () => {
    // 1366 three-byte characters is 4098 bytes: too long, although only 1366 characters.
    expect(() => buildWhatsappText({ to: '+23276123456', text: '€'.repeat(1366) })).toThrow(/limit/)
    expect(() => buildWhatsappText({ to: '+23276123456', text: '€'.repeat(1365) })).not.toThrow()
  })

  it('keeps newlines and tabs (they are ordinary in a message)', () => {
    expect(buildWhatsappText({ to: '+23276123456', text: 'Line one\n\tLine two' }).payload.text).toContain('\n')
  })
})
