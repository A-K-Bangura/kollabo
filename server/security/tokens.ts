import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import {
  normalizeOneTimeSecret,
  SECRET_ALPHABET,
  SECRET_GROUP_LENGTH,
  SECRET_GROUPS,
} from '../../shared/one-time-secret.js'
import { getEnv } from '../env.js'

/**
 * Keyed hashes for secrets that are random and short-lived: transfer secrets, setup secrets, OTP
 * codes. HMAC-SHA256 under a key derived from SESSION_SECRET and bound to a `purpose`, so a hash
 * made for one purpose can never be replayed as another. A leaked database reveals nothing
 * guessable; rotating SESSION_SECRET only invalidates things that were about to expire anyway.
 *
 * (The owner's long-lived PIN is different: it has little entropy, so it uses a slow hash. See
 * secret-hash.ts. Phone numbers use their own permanent key. See contact-crypto.ts.)
 */
function key(purpose: string): Buffer {
  return createHmac('sha256', getEnv().SESSION_SECRET).update(`collabo:key:${purpose}:v1`).digest()
}

/** `hex(HMAC-SHA256(key(purpose), value))`. */
export function keyedHash(purpose: string, value: string): string {
  return createHmac('sha256', key(purpose)).update(value).digest('hex')
}

export function hashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

/** A fresh single-use secret such as `K7QM2-XPA9W-TH4RJ-8DNCE` from the OS CSPRNG (`randomInt` is unbiased). */
export function generateOneTimeSecret(): string {
  const groups: string[] = []
  for (let group = 0; group < SECRET_GROUPS; group += 1) {
    let chars = ''
    for (let index = 0; index < SECRET_GROUP_LENGTH; index += 1) {
      chars += SECRET_ALPHABET.charAt(randomInt(SECRET_ALPHABET.length))
    }
    groups.push(chars)
  }
  return groups.join('-')
}

/**
 * The stored form of a one-time secret, or null when what was typed is not well formed.
 * `bindTo` (the id of the transfer or grant it belongs to) is mixed in, so a secret can only ever
 * verify against the record it was issued for.
 */
export function hashOneTimeSecret(purpose: string, typed: string, bindTo = ''): string | null {
  const canonical = normalizeOneTimeSecret(typed)
  return canonical === null ? null : keyedHash(purpose, `${bindTo}:${canonical}`)
}

/** A six-digit code for a phone check, uniformly random. */
export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

/** An unguessable identifier that is safe in a header or a URL. */
export function randomToken(bytes = 18): string {
  return randomBytes(bytes).toString('base64url')
}
