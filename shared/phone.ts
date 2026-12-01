/**
 * WhatsApp numbers are stored and sent in E.164 form: `+`, a country code that does not start
 * with 0, and at most 15 digits in all (`+23276123456`). Nothing here assumes Sierra Leone: that is
 * only where Collabo's reminders are dated from by default, not where its people have to live.
 */
const E164 = /^\+[1-9][0-9]{6,14}$/

/** What a person typed, as digits with a leading `+` (spaces, dashes, dots and brackets are forgiven), or null. */
export function normalizePhone(input: string): string | null {
  const compact = input.normalize('NFKC').replace(/[\s\-.()]/g, '')
  if (!E164.test(compact)) return null
  // All one digit (+1111111111) is never a real number; refuse it rather than pay to text it.
  if (new Set(compact.slice(1)).size === 1) return null
  return compact
}

/** A number for display: the country-code prefix and the last three digits, never the middle. */
export function maskPhone(e164: string): string {
  if (e164.length < 8) return '+•••'
  return `${e164.slice(0, 4)}${'•'.repeat(Math.max(3, e164.length - 7))}${e164.slice(-3)}`
}

export const PHONE_HELP = 'Include the country code, like +23276123456'
