/**
 * What an owner PIN or passphrase has to look like. Shared so the form can tell people what is
 * wrong before sending anything, and the server can enforce the very same rule.
 *
 * The owner secret protects the few actions that must not be open to everyone who has the
 * project code: handing the Collabo to someone else and changing what it may send. A numeric PIN
 * is allowed (people like them) but must be long, because the server only slows guessing down.
 */
export const OWNER_SECRET_MIN_DIGITS = 8
export const OWNER_SECRET_MIN_PASSPHRASE = 12
export const OWNER_SECRET_MAX = 128

/** Obvious choices that are refused whatever their length. Compared case-insensitively. */
const COMMON = new Set([
  'password',
  'passphrase',
  'letmein',
  'qwertyuiop',
  'iloveyou',
  'welcome',
  'collabo',
  'administrator',
])

/** The secret as it is hashed and compared: Unicode-normalised and trimmed, so what people type matches what they set. */
export function normalizeOwnerSecret(value: string): string {
  return value.normalize('NFKC').trim()
}

function isSequence(digits: string): boolean {
  let up = true
  let down = true
  for (let index = 1; index < digits.length; index += 1) {
    const step = digits.charCodeAt(index) - digits.charCodeAt(index - 1)
    if (step !== 1) up = false
    if (step !== -1) down = false
  }
  return up || down
}

/** A plain-language problem with the secret, or null when it is acceptable. */
export function ownerSecretProblem(raw: string): string | null {
  const value = normalizeOwnerSecret(raw)
  if (value.length > OWNER_SECRET_MAX) return `Use ${OWNER_SECRET_MAX} characters or fewer`

  if (/^[0-9]+$/.test(value)) {
    if (value.length < OWNER_SECRET_MIN_DIGITS) {
      return `A numeric PIN needs at least ${OWNER_SECRET_MIN_DIGITS} digits. A passphrase of ${OWNER_SECRET_MIN_PASSPHRASE}+ characters is stronger.`
    }
    if (new Set(value).size === 1 || isSequence(value)) return 'Choose something less predictable than repeated or counting digits'
    return null
  }

  if (value.length < OWNER_SECRET_MIN_PASSPHRASE) {
    return `A passphrase needs at least ${OWNER_SECRET_MIN_PASSPHRASE} characters`
  }
  if (new Set(value.toLowerCase()).size < 5) return 'Choose something less repetitive'
  if (COMMON.has(value.toLowerCase().replace(/[^a-z]/g, ''))) return 'That is too easy to guess'
  return null
}
