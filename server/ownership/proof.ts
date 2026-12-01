import { z } from 'zod'
import { OWNER_ACTIONS, type OwnerAction } from '../../shared/constants.js'
import type { Database } from '../db/client.js'
import { ownerProofUses } from '../db/schema.js'
import { sql } from 'drizzle-orm'
import { ApiError, pgErrorCode, UNIQUE_VIOLATION } from '../errors.js'
import { hashesMatch, keyedHash, randomToken } from '../security/tokens.js'
import { OWNER_PROOF_TTL_SECONDS } from './policy.js'

/** The request header an owner proof travels in. Deliberately not a cookie: nothing about it is ambient. */
export const OWNER_PROOF_HEADER = 'x-owner-proof'

/**
 * What a fresh proof says. It is valid for ONE action, in ONE Collabo, for ONE owner, under ONE
 * credential version, for a few minutes, and it can be used once. There is no "elevated session":
 * every sensitive action needs its own proof, obtained by presenting the owner secret again.
 */
export interface ProofClaims {
  projectId: string
  memberId: string
  version: number
  action: OwnerAction
  nonce: string
  /** Milliseconds since epoch. */
  expiresAt: number
}

const claimsSchema = z.object({
  p: z.uuid(),
  m: z.uuid(),
  v: z.number().int().min(1),
  a: z.enum(OWNER_ACTIONS),
  n: z.string().min(16).max(64),
  e: z.number().int(),
})

export function issueProof(
  input: Pick<ProofClaims, 'projectId' | 'memberId' | 'version' | 'action'>,
  nowMs = Date.now(),
): { token: string; claims: ProofClaims } {
  const claims: ProofClaims = {
    ...input,
    nonce: randomToken(18),
    expiresAt: nowMs + OWNER_PROOF_TTL_SECONDS * 1000,
  }
  const payload = Buffer.from(
    JSON.stringify({ p: claims.projectId, m: claims.memberId, v: claims.version, a: claims.action, n: claims.nonce, e: Math.floor(claims.expiresAt / 1000) }),
  ).toString('base64url')
  return { token: `${payload}.${keyedHash('owner-proof', payload)}`, claims }
}

/** The claims inside a genuine, unexpired token, or null for anything forged, damaged or stale. */
export function readProof(token: string, nowMs = Date.now()): ProofClaims | null {
  const [payload, signature, ...extra] = token.split('.')
  if (!payload || !signature || extra.length > 0) return null
  if (!hashesMatch(signature, keyedHash('owner-proof', payload))) return null

  let json: unknown
  try {
    json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  const parsed = claimsSchema.safeParse(json)
  if (!parsed.success) return null
  const claims: ProofClaims = {
    projectId: parsed.data.p,
    memberId: parsed.data.m,
    version: parsed.data.v,
    action: parsed.data.a,
    nonce: parsed.data.n,
    expiresAt: parsed.data.e * 1000,
  }
  return claims.expiresAt > nowMs ? claims : null
}

/**
 * Uses the proof up. Runs in the same transaction as the action it authorises: if the action
 * fails the use is rolled back with it (nothing happened, so the person need not start over),
 * and if two requests race with one proof, the primary key lets exactly one through.
 */
export async function consumeProof(db: Database, claims: ProofClaims): Promise<void> {
  try {
    await db.insert(ownerProofUses).values({
      nonce: claims.nonce,
      projectId: claims.projectId,
      expiresAt: new Date(claims.expiresAt),
    })
  } catch (error) {
    if (pgErrorCode(error) === UNIQUE_VIOLATION) throw new ApiError('OWNER_PROOF_REQUIRED')
    throw error
  }
  // Housekeeping: a used nonce only matters until its proof would have expired anyway.
  await db.delete(ownerProofUses).where(sql`${ownerProofUses.expiresAt} < now() - interval '1 hour'`)
}
