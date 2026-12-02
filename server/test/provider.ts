import { afterEach } from 'vitest'
import type { ProviderStatus } from '../../shared/constants.js'
import { overrideTransport } from '../ziph/transport.js'
import type { MessageTransport, SendOutcome, StatusOutcome } from '../ziph/types.js'

export interface SentRequest {
  idempotencyKey: string
  body: string
  /** What the fake said back. */
  outcome: SendOutcome
}

/**
 * `afterAccepting`: the provider really accepted the message, but what reaches Collabo is the given
 * failure (a dropped connection, a 502): the case that makes idempotency keys necessary.
 */
type Scripted = SendOutcome | ((request: { idempotencyKey: string; body: string }) => SendOutcome) | { afterAccepting: SendOutcome }

/**
 * A stand-in for Ziph that behaves the way its reference says it does where it matters here:
 * the same Idempotency-Key with the same body answers with the EXISTING result (200) instead of
 * sending again, and the same key with a different body is an IDEMPOTENCY_CONFLICT. Everything
 * else is scripted per test. It records every request exactly as the dispatcher made it.
 */
export class FakeProvider implements MessageTransport {
  readonly mode = 'live' as const
  readonly requests: SentRequest[] = []
  readonly statusChecks: string[] = []
  /** Outcomes to return, in order, before falling back to "accepted". */
  readonly script: Scripted[] = []
  private readonly byKey = new Map<string, { id: string; body: string }>()
  private readonly statuses = new Map<string, ProviderStatus>()
  statusScript: StatusOutcome[] = []
  private counter = 0

  /** Messages that were really accepted (a retry of the same key is not a second one). */
  get accepted(): number {
    return this.byKey.size
  }

  async send(input: { idempotencyKey: string; body: string }): Promise<SendOutcome> {
    const scripted = this.script.shift()
    let outcome: SendOutcome
    if (scripted && 'afterAccepting' in scripted) {
      const real = this.accept(input)
      if (real.kind === 'accepted' && !this.byKey.has(input.idempotencyKey)) {
        this.byKey.set(input.idempotencyKey, { id: real.providerId, body: input.body })
      }
      outcome = scripted.afterAccepting
    } else {
      outcome = scripted ? (typeof scripted === 'function' ? scripted(input) : scripted) : this.accept(input)
      if (outcome.kind === 'accepted' && !this.byKey.has(input.idempotencyKey)) {
        this.byKey.set(input.idempotencyKey, { id: outcome.providerId, body: input.body })
      }
    }
    this.requests.push({ ...input, outcome })
    return outcome
  }

  private accept(input: { idempotencyKey: string; body: string }): SendOutcome {
    const known = this.byKey.get(input.idempotencyKey)
    if (known) {
      if (known.body !== input.body) {
        return { kind: 'conflict', http: 409, code: 'IDEMPOTENCY_CONFLICT', requestId: 'req-conflict' }
      }
      return {
        kind: 'accepted',
        http: 200,
        providerId: known.id,
        providerStatus: this.statuses.get(known.id) ?? 'accepted',
        failureCode: null,
        recipientMasked: null,
        requestId: 'req-existing',
      }
    }
    this.counter += 1
    return {
      kind: 'accepted',
      http: 201,
      providerId: `00000000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`,
      providerStatus: 'accepted',
      failureCode: null,
      recipientMasked: '+232•••456',
      requestId: `req-${this.counter}`,
    }
  }

  async getStatus(providerMessageId: string): Promise<StatusOutcome> {
    this.statusChecks.push(providerMessageId)
    const scripted = this.statusScript.shift()
    if (scripted) return scripted
    return {
      kind: 'status',
      providerStatus: this.statuses.get(providerMessageId) ?? 'accepted',
      failureCode: null,
      events: [],
      requestId: 'req-status',
    }
  }

  /** Make the provider report this message as delivered (or anything else) from now on. */
  setStatus(providerMessageId: string, status: ProviderStatus): void {
    this.statuses.set(providerMessageId, status)
  }

  /** The text of the n-th request, parsed back from its frozen JSON body. */
  textOf(index: number): string {
    return (JSON.parse(this.requests[index]!.body) as { text: string }).text
  }
  toOf(index: number): string {
    return (JSON.parse(this.requests[index]!.body) as { to: string }).to
  }

  /** The most recent six-digit code sent to a number (what the person would read on their phone). */
  lastCodeTo(phone: string): string | null {
    for (let index = this.requests.length - 1; index >= 0; index -= 1) {
      if (this.toOf(index) !== phone) continue
      const match = /code is (\d{6})/.exec(this.textOf(index))
      if (match) return match[1]!
    }
    return null
  }
}

/** Installs a fresh scripted provider as THE transport for the current test. Restored automatically. */
export function installFakeProvider(): FakeProvider {
  const provider = new FakeProvider()
  overrideTransport(provider)
  return provider
}

afterEach(() => overrideTransport(null))

/** Handy canned outcomes. */
export const outcomes = {
  retry: (code = 'SERVICE_UNAVAILABLE', http: number | null = 503, uncertain = false): SendOutcome => ({
    kind: 'retry',
    http,
    code,
    uncertain,
    retryAfterSeconds: null,
    requestId: 'req-retry',
  }),
  uncertain: (): SendOutcome => ({
    kind: 'retry',
    http: 502,
    code: 'SEND_OUTCOME_UNKNOWN',
    uncertain: true,
    retryAfterSeconds: null,
    requestId: 'req-uncertain',
  }),
  rejected: (code = 'PROVIDER_REJECTED'): SendOutcome => ({
    kind: 'rejected',
    http: 422,
    code,
    reason: 'provider',
    requestId: 'req-rejected',
  }),
  paused: (health: 'auth_failed' | 'plan_expired' | 'channel_disconnected' | 'quota_exhausted', http = 402): SendOutcome => ({
    kind: 'paused',
    http,
    code: health === 'plan_expired' ? 'PLAN_EXPIRED' : health === 'quota_exhausted' ? 'MESSAGE_QUOTA_EXCEEDED' : health === 'channel_disconnected' ? 'CHANNEL_DISCONNECTED' : 'AUTH_REQUIRED',
    health,
    requestId: 'req-paused',
  }),
}
