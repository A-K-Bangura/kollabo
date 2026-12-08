import type { ProviderHealth, ProviderStatus } from '../../shared/constants.js'

/**
 * What came back from asking Ziph to send a message, reduced to the decision Collabo has to make.
 * Branching is on HTTP status and the machine-readable `error.code`, never on message wording
 * (the provider says the wording is for display only).
 */
export type SendOutcome =
  /** 201 (new), 200 (this key was already used: its existing result) or 202 (still processing). NOT delivery. */
  | {
      kind: 'accepted'
      http: 200 | 201 | 202
      providerId: string
      providerStatus: ProviderStatus
      failureCode: string | null
      recipientMasked: string | null
      requestId: string | null
    }
  /** Definitely not sent and will not be: fix the input or the conditions, do not retry as is. */
  | {
      kind: 'rejected'
      http: number
      code: string
      reason: 'validation' | 'provider' | 'capability'
      requestId: string | null
    }
  /** Nothing can be sent until someone fixes the account: wrong key, no plan, channel disconnected, no allowance. */
  | { kind: 'paused'; http: number | null; code: string; health: Exclude<ProviderHealth, 'ok'>; requestId: string | null }
  /** The same Idempotency-Key was used for different content: a bug in Collabo. Stop and alert. */
  | { kind: 'conflict'; http: number; code: string; requestId: string | null }
  /**
   * Try again with the SAME key and the SAME body. `uncertain` means the message may already have
   * gone out (so the key must never change and the body must never be edited).
   */
  | {
      kind: 'retry'
      http: number | null
      code: string
      uncertain: boolean
      retryAfterSeconds: number | null
      requestId: string | null
    }

export interface StatusEvent {
  status: ProviderStatus
  failureCode: string | null
  occurredAt: string
}

export type StatusOutcome =
  | {
      kind: 'status'
      providerStatus: ProviderStatus
      failureCode: string | null
      events: StatusEvent[]
      requestId: string | null
    }
  | { kind: 'not_found'; requestId: string | null }
  | { kind: 'paused'; http: number | null; code: string; health: Exclude<ProviderHealth, 'ok'>; requestId: string | null }
  | { kind: 'retry'; http: number | null; code: string; retryAfterSeconds: number | null; requestId: string | null }

/** The result of asking the provider whether our credentials and address work, without sending anything. */
export type ConnectionCheck =
  | { ok: true; requestId: string | null }
  | {
      ok: false
      /** A provider error code (`AUTH_REQUIRED`) or one of ours (`NETWORK_DNS`, `NO_API_KEY`). Never message text. */
      code: string
      http: number | null
      health: Exclude<ProviderHealth, 'ok'> | null
      requestId: string | null
    }

/** What the dispatcher needs from a messaging provider. Ziph is the only real one; tests and dry runs provide others. */
export interface MessageTransport {
  /** 'dry_run' sends nothing at all. */
  readonly mode: 'live' | 'dry_run'
  send(input: { idempotencyKey: string; body: string }): Promise<SendOutcome>
  getStatus(providerMessageId: string): Promise<StatusOutcome>
}
