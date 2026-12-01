import { normalizePhone } from '../../shared/phone.js'

/** The provider's documented maximum for a text, in UTF-8 bytes. */
export const MAX_TEXT_BYTES = 4096

export class PayloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PayloadError'
  }
}

/**
 * The only request body Collabo ever sends: WhatsApp, text only. No image, no reply buttons, no
 * menu (those are documented provider features and out of scope). Keys are written in a fixed
 * order, so the same inputs always make the same bytes.
 */
export interface WhatsappTextPayload {
  channel_type: 'whatsapp'
  to: string
  text: string
  channel_id?: string
}

// Newlines and tabs are fine in a message; other control characters are not.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

/**
 * Checks and freezes one message. Run before anything is queued and again before it is sent, so a
 * body that the provider would refuse never reaches it. The result's `body` is the exact JSON that
 * will be sent, and the exact JSON every retry of this message must send again.
 */
export function buildWhatsappText(input: { to: string; text: string; channelId?: string | null }): {
  payload: WhatsappTextPayload
  body: string
} {
  const to = normalizePhone(input.to)
  if (!to) throw new PayloadError('Recipient is not a valid international number')

  const text = input.text.trim()
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes < 1) throw new PayloadError('Message text is empty')
  if (bytes > MAX_TEXT_BYTES) throw new PayloadError(`Message text is ${bytes} bytes; the limit is ${MAX_TEXT_BYTES}`)
  if (FORBIDDEN_CONTROL.test(text)) throw new PayloadError('Message text contains control characters')

  const payload: WhatsappTextPayload = {
    channel_type: 'whatsapp',
    to,
    text,
    ...(input.channelId ? { channel_id: input.channelId } : {}),
  }
  return { payload, body: JSON.stringify(payload) }
}

/** Reads a frozen body back, for display of its masked destination and to re-validate before a retry. */
export function parseFrozenBody(body: string): WhatsappTextPayload {
  const parsed = JSON.parse(body) as Partial<WhatsappTextPayload>
  if (parsed.channel_type !== 'whatsapp' || typeof parsed.to !== 'string' || typeof parsed.text !== 'string') {
    throw new PayloadError('Frozen body is not a WhatsApp text')
  }
  return parsed as WhatsappTextPayload
}
