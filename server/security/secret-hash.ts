import { randomBytes, timingSafeEqual } from 'node:crypto'
import { argon2idAsync } from '@noble/hashes/argon2.js'
import { normalizeOwnerSecret } from '../../shared/owner-secret.js'

/**
 * Owner PINs and passphrases: Argon2id, a unique random salt per secret, and an encoded string
 * that carries its own parameters (`$argon2id$v=19$m=…,t=…,p=…$salt$hash`) so the cost can be
 * raised later while old hashes keep verifying.
 *
 * The cost is OWASP's minimum recommendation for Argon2id (19 MiB, 2 passes, 1 lane). It is the
 * pure-JavaScript implementation from @noble/hashes (audited, no native binary, so it runs the
 * same on Vercel and in tests): roughly 0.4 s per check, which is fine for something people do
 * a few times a month and unwelcome for an attacker.
 *
 * Machine-generated secrets with plenty of entropy (transfer secrets, OTPs) do NOT use this:
 * see tokens.ts.
 */
interface Cost {
  /** Memory in KiB. */
  m: number
  /** Passes. */
  t: number
  /** Lanes. */
  p: number
}

const PRODUCTION_COST: Cost = { m: 19456, t: 2, p: 1 }
const OUTPUT_BYTES = 32
const SALT_BYTES = 16
/** Refuse to run a stored hash whose parameters could exhaust a function's memory. */
const MAX_MEMORY_KIB = 64 * 1024
const MAX_PASSES = 6

let cost: Cost = PRODUCTION_COST

/** Test seam: the test suite hashes dozens of secrets, so it asks for the cheapest valid parameters. */
export function enableCheapSecretHashingForTests(): void {
  cost = { m: 8, t: 1, p: 1 }
}

/** Test seam: back to the real parameters (one test checks them). */
export function enableProductionSecretHashingForTests(): void {
  cost = PRODUCTION_COST
}

export const PRODUCTION_SECRET_COST: Readonly<Cost> = PRODUCTION_COST

const PATTERN = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64').replace(/=+$/, '')

async function derive(secret: string, salt: Uint8Array, parameters: Cost): Promise<Uint8Array> {
  return argon2idAsync(normalizeOwnerSecret(secret), salt, { ...parameters, dkLen: OUTPUT_BYTES })
}

export async function hashSecret(secret: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const hash = await derive(secret, salt, cost)
  return `$argon2id$v=19$m=${cost.m},t=${cost.t},p=${cost.p}$${b64(salt)}$${b64(hash)}`
}

/** True only for the secret that produced `encoded`. Constant-time comparison; malformed input is simply false. */
export async function verifySecret(secret: string, encoded: string): Promise<boolean> {
  const match = PATTERN.exec(encoded)
  if (!match) return false
  const parameters: Cost = { m: Number(match[1]), t: Number(match[2]), p: Number(match[3]) }
  if (parameters.m > MAX_MEMORY_KIB || parameters.t > MAX_PASSES || parameters.p < 1 || parameters.p > 4) {
    return false
  }
  if (parameters.m < 8 * parameters.p) return false

  const salt = Buffer.from(match[4]!, 'base64')
  const expected = Buffer.from(match[5]!, 'base64')
  if (expected.length !== OUTPUT_BYTES) return false
  const actual = Buffer.from(await derive(secret, salt, parameters))
  return timingSafeEqual(actual, expected)
}

let dummy: Promise<string> | undefined

/**
 * Spends the same time as a real check. Used when there is nothing to compare against (no owner
 * secret exists yet), so the response time does not reveal that.
 */
export async function verifyAgainstNothing(secret: string): Promise<false> {
  dummy ??= hashSecret('collabo-no-such-owner-secret')
  await verifySecret(secret, await dummy)
  return false
}
