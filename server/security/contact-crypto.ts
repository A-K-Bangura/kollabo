import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { getEnv, keyBytes, requireContactKey } from '../env.js'
import { ApiError } from '../errors.js'

/**
 * Encryption for things that must be readable again by the server but never sit in the database
 * in the clear: members' WhatsApp numbers, and the exact body of a message that is about to be
 * sent. AES-256-GCM, a fresh random 96-bit nonce for every value, and an `aad` string that is
 * authenticated but not stored. The `aad` ties a ciphertext to what it is for (and, for messages,
 * to the row it belongs to), so a value copied into another column or row fails to open.
 *
 * Format: `v1.<keyId>.<nonce>.<ciphertext>.<tag>` (base64url). The key id says which key sealed
 * it, so the previous key can still open old values while the current one seals new ones.
 */
interface Key {
  id: string
  bytes: Buffer
}

function toKey(base64: string): Key {
  const raw = Buffer.from(base64, 'base64')
  // The id is taken from the configured value, the cipher key from keyBytes (32 bytes, derived if the secret is longer).
  return { id: createHash('sha256').update(raw).digest('hex').slice(0, 8), bytes: keyBytes(base64) }
}

function keyring(): { current: Key; previous: Key | null } {
  const env = getEnv()
  const current = toKey(requireContactKey())
  return { current, previous: env.CONTACT_ENCRYPTION_KEY_PREVIOUS ? toKey(env.CONTACT_ENCRYPTION_KEY_PREVIOUS) : null }
}

export function seal(plain: string, aad: string): string {
  const { current } = keyring()
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', current.bytes, nonce)
  cipher.setAAD(Buffer.from(aad))
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return ['v1', current.id, nonce.toString('base64url'), ciphertext.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.')
}

/** The text inside a sealed value. Throws (without saying why) for anything tampered with, moved, or sealed by an unknown key. */
export function open(token: string, aad: string): string {
  const [version, keyId, nonce, ciphertext, tag, ...extra] = token.split('.')
  const { current, previous } = keyring()
  const key = keyId === current.id ? current : keyId === previous?.id ? previous : null
  if (version !== 'v1' || !key || !nonce || !ciphertext || !tag || extra.length > 0) {
    throw new Error('Cannot open stored value')
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.bytes, Buffer.from(nonce, 'base64url'))
    decipher.setAAD(Buffer.from(aad))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('Cannot open stored value')
  }
}

const PHONE_AAD = 'collabo:phone:v1'

export const encryptPhone = (e164: string) => seal(e164, PHONE_AAD)
export const decryptPhone = (token: string) => open(token, PHONE_AAD)

/** Message bodies are bound to their own row, so one cannot be pasted onto another. */
export const sealPayload = (json: string, jobId: string) => seal(json, `collabo:payload:v1:${jobId}`)
export const openPayload = (token: string, jobId: string) => open(token, `collabo:payload:v1:${jobId}`)

/**
 * A keyed fingerprint of a number: equal numbers give equal fingerprints, so the database can
 * enforce "one member per number" and rate limits can count per number, without anyone
 * decrypting anything. Keyed with the permanent access-code pepper, so it does not change when the
 * encryption key is rotated.
 */
export function phoneFingerprint(e164: string): string {
  return createHmac('sha256', getEnv().ACCESS_CODE_PEPPER).update(`collabo:phone-index:v1:${e164}`).digest('hex')
}

/** Throws the standard "messaging is not available" refusal when no key is configured. */
export function assertContactKeyConfigured(): void {
  try {
    requireContactKey()
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError('NOTIFICATIONS_UNAVAILABLE')
  }
}
