import { getEnv, type SendMode } from '../env.js'
import { ZiphClient } from './client.js'
import type { ConnectionCheck, MessageTransport, SendOutcome, StatusOutcome } from './types.js'

/**
 * A transport that sends nothing: the whole pipeline (outbox, leases, retries, status checks) can
 * be exercised in development and staging without a single message leaving the machine. Every
 * message is "accepted" with an id that says plainly it never existed.
 */
class DryRunTransport implements MessageTransport {
  readonly mode = 'dry_run' as const

  async send(input: { idempotencyKey: string }): Promise<SendOutcome> {
    return {
      kind: 'accepted',
      http: 201,
      providerId: `dry-run:${input.idempotencyKey}`,
      providerStatus: 'accepted',
      failureCode: null,
      recipientMasked: null,
      requestId: null,
    }
  }

  async getStatus(): Promise<StatusOutcome> {
    return { kind: 'status', providerStatus: 'accepted', failureCode: null, events: [], requestId: null }
  }
}

let override: MessageTransport | null | undefined

/** Test seam: run the real dispatcher against a scripted provider. `null` restores the real choice. */
export function overrideTransport(next: MessageTransport | null): void {
  override = next ?? undefined
}

/** True only if the configuration says messages may leave the machine. */
export function sendMode(): SendMode {
  if (override) return override.mode === 'live' ? 'live' : 'dry_run'
  return getEnv().ZIPH_SEND_ENABLED
}

export type TransportChoice =
  | { ok: true; transport: MessageTransport }
  | { ok: false; reason: 'off' | 'misconfigured' }

/**
 * Which transport to use right now. `off` (the default) means nothing is dispatched at all. A live
 * mode without an API key is a configuration error, never a reason to quietly drop messages.
 */
export function selectTransport(): TransportChoice {
  if (override) return { ok: true, transport: override }
  const env = getEnv()
  if (env.ZIPH_SEND_ENABLED === 'off') return { ok: false, reason: 'off' }
  if (env.ZIPH_SEND_ENABLED === 'dry_run') return { ok: true, transport: new DryRunTransport() }
  if (!env.ZIPH_API_KEY) return { ok: false, reason: 'misconfigured' }
  return { ok: true, transport: new ZiphClientTransport(new ZiphClient({ apiKey: env.ZIPH_API_KEY, baseUrl: env.ZIPH_BASE_URL })) }
}

class ZiphClientTransport implements MessageTransport {
  readonly mode = 'live' as const
  private readonly client: ZiphClient
  constructor(client: ZiphClient) {
    this.client = client
  }
  send(input: { idempotencyKey: string; body: string }) {
    return this.client.send(input)
  }
  getStatus(providerMessageId: string) {
    return this.client.getStatus(providerMessageId)
  }
}

/** The channel to send from, or null to let the provider use the account's default WhatsApp channel. */
export function configuredChannelId(): string | null {
  return getEnv().ZIPH_WHATSAPP_CHANNEL_ID ?? null
}

/** Whether a phone check can really be delivered: only live sending can carry a code to a person. */
export function canDeliverCodes(): boolean {
  const choice = selectTransport()
  return choice.ok && choice.transport.mode === 'live'
}

/**
 * Checks the provider connection from the CONFIGURED address and key, whatever the send switch says (so
 * credentials can be proved before sending is ever switched on). Sends nothing.
 */
export async function testConnection(): Promise<ConnectionCheck> {
  const env = getEnv()
  if (!env.ZIPH_API_KEY) return { ok: false, code: 'NO_API_KEY', http: null, health: null, requestId: null }
  return new ZiphClient({ apiKey: env.ZIPH_API_KEY, baseUrl: env.ZIPH_BASE_URL }).checkConnection()
}
