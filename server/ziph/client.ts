import { z } from 'zod'
import { PROVIDER_STATUSES, type ProviderHealth, type ProviderStatus } from '../../shared/constants.js'
import type { SendOutcome, StatusEvent, StatusOutcome } from './types.js'

export interface ZiphConfig {
  apiKey: string
  /** Origin only, e.g. https://api.ziph.dev */
  baseUrl: string
  /** Per request. The function that calls this has its own, longer, budget. */
  timeoutMs?: number
  /** Replaceable so tests can answer with the provider's documented responses. */
  fetch?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 8000
/** Never wait longer than this on a provider's "retry after", whatever it says. */
const MAX_RETRY_AFTER_SECONDS = 15 * 60

/* ----------------------------- response shapes ---------------------------- */

const metaSchema = z.object({ request_id: z.string().optional() }).passthrough()

const messageSchema = z.object({
  id: z.string().min(1),
  channel_type: z.string(),
  recipient_masked: z.string().nullable().optional(),
  status: z.string(),
  provider_message_id: z.string().nullable().optional(),
  failure_code: z.string().nullable().optional(),
})

const detailSchema = messageSchema.extend({
  events: z
    .array(z.object({ status: z.string(), failure_code: z.string().nullable().optional(), occurred_at: z.string() }))
    .default([]),
})

const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string().optional() }),
  meta: metaSchema.optional(),
})

const successSchema = <T extends z.ZodType>(data: T) => z.object({ data, meta: metaSchema.optional() })

/* ------------------------------- classification --------------------------- */

const KNOWN_STATUS = new Set<string>(PROVIDER_STATUSES)

/**
 * A status string from the provider as one of the documented values. Anything else is kept as
 * `unknown` (the documented "outcome unconfirmed" value) rather than guessed at.
 */
export function toProviderStatus(raw: string): ProviderStatus {
  return KNOWN_STATUS.has(raw) ? (raw as ProviderStatus) : 'unknown'
}

function retryAfter(headers: Headers): number | null {
  const raw = headers.get('retry-after')
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), MAX_RETRY_AFTER_SECONDS)
  const date = Date.parse(raw)
  if (Number.isNaN(date)) return null
  return Math.min(Math.max(0, Math.ceil((date - Date.now()) / 1000)), MAX_RETRY_AFTER_SECONDS)
}

/** The conditions under which nothing at all can be sent until someone fixes the account. */
function pausedHealth(status: number, code: string): Exclude<ProviderHealth, 'ok'> | null {
  switch (code) {
    case 'AUTH_REQUIRED':
    case 'FORBIDDEN':
      return 'auth_failed'
    case 'PLAN_EXPIRED':
    case 'BILLING_CONFLICT':
      return 'plan_expired'
    case 'CHANNEL_DISCONNECTED':
      return 'channel_disconnected'
    case 'MESSAGE_QUOTA_EXCEEDED':
    case 'NUMBER_LIMIT_EXCEEDED':
      return 'quota_exhausted'
    case 'NOT_FOUND':
      return 'misconfigured' // e.g. a channel id that is not in this account
  }
  if (status === 401 || status === 403) return 'auth_failed'
  if (status === 402) return 'plan_expired'
  if (status === 404) return 'misconfigured'
  return null
}

/**
 * Turns a failed HTTP response into the one thing Collabo should do about it. The table this
 * implements is in docs/COLLABO_V3_OWNERSHIP_AND_NOTIFICATIONS.md §7.3.
 */
function classifyFailure(status: number, rawCode: string, headers: Headers, requestId: string | null): SendOutcome {
  // A response with no usable error body still gets a code, so it can be recorded and shown.
  const code = rawCode || `HTTP_${status}`
  if (code === 'IDEMPOTENCY_CONFLICT') return { kind: 'conflict', http: status, code, requestId }

  const health = pausedHealth(status, code)
  if (health) return { kind: 'paused', http: status, code, health, requestId }

  if (status === 400 || code === 'VALIDATION_ERROR') {
    return { kind: 'rejected', http: status, code, reason: 'validation', requestId }
  }
  if (
    status === 422 ||
    code === 'PROVIDER_REJECTED' ||
    code === 'CHANNEL_TYPE_MISMATCH' ||
    code === 'MESSAGE_TYPE_UNAVAILABLE' ||
    code === 'CONNECTION_METHOD_UNSUPPORTED' ||
    code === 'METHOD_NOT_ALLOWED'
  ) {
    const capability = code !== 'PROVIDER_REJECTED' && !code.startsWith('HTTP_')
    return { kind: 'rejected', http: status, code, reason: capability ? 'capability' : 'provider', requestId }
  }

  // Everything below is worth trying again with the same key and the same body.
  if (code === 'RATE_LIMITED' || status === 429) {
    return { kind: 'retry', http: status, code, uncertain: false, retryAfterSeconds: retryAfter(headers), requestId }
  }
  // 500 and 502 mean the message may or may not have gone out; the key must never change.
  if (status === 500 || status === 502 || code === 'INTERNAL_SERVER_ERROR' || code === 'SEND_OUTCOME_UNKNOWN') {
    return { kind: 'retry', http: status, code, uncertain: true, retryAfterSeconds: retryAfter(headers), requestId }
  }
  // 503 (service, provider or channel type unavailable) and 504 (timed out BEFORE dispatch).
  if (status === 503 || status === 504 || code === 'PROVIDER_UNAVAILABLE' || code === 'SERVICE_UNAVAILABLE' || code === 'CHANNEL_TYPE_UNAVAILABLE' || code === 'PROVIDER_TIMEOUT') {
    return { kind: 'retry', http: status, code, uncertain: false, retryAfterSeconds: retryAfter(headers), requestId }
  }
  // An answer this table does not know. Treat it as uncertain, so nothing is ever re-keyed or edited.
  return { kind: 'retry', http: status, code, uncertain: true, retryAfterSeconds: retryAfter(headers), requestId }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function requestIdOf(body: unknown): string | null {
  const meta = (body as { meta?: { request_id?: unknown } } | null)?.meta
  return typeof meta?.request_id === 'string' ? meta.request_id : null
}

/* --------------------------------- client --------------------------------- */

/**
 * A small, typed HTTP client for the two Ziph endpoints Collabo uses:
 *   POST /v1/messages        send a WhatsApp text
 *   GET  /v1/messages/{id}   a message and its status history
 * The list endpoint is deliberately not used: the outbox is the record, and the provider's
 * recipient filter takes a full number.
 *
 * It never logs a key, a body or a number, never retries by itself (the dispatcher decides, with
 * the outbox's own bookkeeping), and always sends exactly the body it is handed.
 */
export class ZiphClient {
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly timeoutMs: number
  private readonly doFetch: typeof fetch

  constructor(config: ZiphConfig) {
    this.apiKey = config.apiKey
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.doFetch = config.fetch ?? fetch
  }

  private async request(method: 'GET' | 'POST', path: string, init: { idempotencyKey?: string; body?: string } = {}) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: 'application/json',
    }
    if (method === 'POST') {
      headers['content-type'] = 'application/json'
      if (init.idempotencyKey) headers['idempotency-key'] = init.idempotencyKey
    }
    return this.doFetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
      cache: 'no-store',
    })
  }

  async send(input: { idempotencyKey: string; body: string }): Promise<SendOutcome> {
    let response: Response
    try {
      response = await this.request('POST', '/v1/messages', input)
    } catch {
      // A timeout or a dropped connection after the request left: the message may have been accepted.
      return { kind: 'retry', http: null, code: 'NETWORK_ERROR', uncertain: true, retryAfterSeconds: null, requestId: null }
    }

    const body = await readJson(response)
    const requestId = requestIdOf(body)

    if (response.status === 200 || response.status === 201 || response.status === 202) {
      const parsed = successSchema(messageSchema).safeParse(body)
      if (!parsed.success) {
        // It said yes but not in a way we can track. The key makes a retry safe.
        return { kind: 'retry', http: response.status, code: 'MALFORMED_RESPONSE', uncertain: true, retryAfterSeconds: null, requestId }
      }
      const message = parsed.data.data
      return {
        kind: 'accepted',
        http: response.status,
        providerId: message.id,
        providerStatus: toProviderStatus(message.status),
        failureCode: message.failure_code ?? null,
        recipientMasked: message.recipient_masked ?? null,
        requestId,
      }
    }

    const failure = errorSchema.safeParse(body)
    return classifyFailure(response.status, failure.success ? failure.data.error.code : '', response.headers, requestId)
  }

  async getStatus(providerMessageId: string): Promise<StatusOutcome> {
    let response: Response
    try {
      response = await this.request('GET', `/v1/messages/${encodeURIComponent(providerMessageId)}`)
    } catch {
      return { kind: 'retry', http: null, code: 'NETWORK_ERROR', retryAfterSeconds: null, requestId: null }
    }

    const body = await readJson(response)
    const requestId = requestIdOf(body)

    if (response.status === 200) {
      const parsed = successSchema(detailSchema).safeParse(body)
      if (!parsed.success) {
        return { kind: 'retry', http: 200, code: 'MALFORMED_RESPONSE', retryAfterSeconds: null, requestId }
      }
      const detail = parsed.data.data
      const events: StatusEvent[] = detail.events.map((event) => ({
        status: toProviderStatus(event.status),
        failureCode: event.failure_code ?? null,
        occurredAt: event.occurred_at,
      }))
      return {
        kind: 'status',
        providerStatus: toProviderStatus(detail.status),
        failureCode: detail.failure_code ?? null,
        events,
        requestId,
      }
    }
    if (response.status === 404) return { kind: 'not_found', requestId }

    const failure = errorSchema.safeParse(body)
    const code = failure.success ? failure.data.error.code : ''
    const health = pausedHealth(response.status, code)
    if (health && code !== 'NOT_FOUND') return { kind: 'paused', http: response.status, code, health, requestId }
    return { kind: 'retry', http: response.status, code: code || 'UNEXPECTED_RESPONSE', retryAfterSeconds: retryAfter(response.headers), requestId }
  }
}
