import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { getEnv } from '../env.js'

/**
 * The public enrollment link is `/join/<key>.<mac>`.
 *
 *   key  16 random bytes, stored (so the link can be looked up). On its own it is only a handle.
 *   mac  16 bytes of HMAC-SHA256 over the project and the key, under a key derived from ACCESS_CODE_PEPPER.
 *
 * Both halves are needed, and the mac cannot be computed without the server's secret, so a leaked database does not
 * leak working links. The owner can still copy the link whenever they like, because the server can recompute the
 * mac. Rotating the link replaces the key; the old link then matches nothing. The link is distinct from the shared
 * project code, from personal access codes and from the owner PIN, and it grants nothing but a place to sign up.
 */
const PART = /^[A-Za-z0-9_-]{22}$/

export function newLinkKey(): string {
  return randomBytes(16).toString('base64url')
}

function mac(projectId: string, key: string): string {
  return createHmac('sha256', getEnv().ACCESS_CODE_PEPPER)
    .update(`collabo:enroll-link:v1:${projectId}:${key}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url')
}

export function makeToken(projectId: string, key: string): string {
  return `${key}.${mac(projectId, key)}`
}

/** The two halves of what was typed or pasted, or null when it cannot possibly be one of ours. */
export function splitToken(token: string): { key: string; mac: string } | null {
  const [key, given, ...extra] = token.split('.')
  if (!key || !given || extra.length > 0 || !PART.test(key) || !PART.test(given)) return null
  return { key, mac: given }
}

export function macMatches(projectId: string, key: string, given: string): boolean {
  const expected = Buffer.from(mac(projectId, key))
  const offered = Buffer.from(given)
  return expected.length === offered.length && timingSafeEqual(expected, offered)
}
