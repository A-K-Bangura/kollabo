import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { LIMITS } from '../../shared/constants.js'
import { getEnv } from '../env.js'

export const SESSION_COOKIE = 'collabo_session'
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30

/**
 * What one browser is signed in to: every Collabo whose code it has entered (and not left),
 * and which of them it is inside right now. It lives in a single signed cookie, so the server
 * stays stateless and nothing about it can be forged: a browser can only ever switch between
 * Collabos it really entered a code for.
 *
 * Each entry carries its own expiry and the Collabo's `session_version` at the time. A
 * regenerated or rotated code bumps the version, which ends that one entry and leaves the
 * browser's other Collabos untouched.
 */
export interface WalletEntry {
  projectId: string
  version: number
  /** Milliseconds since epoch. Fixed when the code was entered: switching never extends it. */
  expiresAt: number
  /**
   * Managed Collabos only: the ONE member this entry is signed in as, and the epoch of their personal access code it
   * was issued under. Both are written by the server after it checked a code, inside a signed cookie, so a browser
   * cannot choose a different person. A reset or removal bumps the epoch, which ends the entry.
   */
  memberId?: string
  credentialVersion?: number
}

/** The member scope of a Managed entry. */
export interface MemberScope {
  memberId: string
  credentialVersion: number
}

export interface Wallet {
  /** The Collabo requests are about, or null when none is chosen. Always one of `entries`, or null. */
  active: string | null
  /** Most recently used first. */
  entries: WalletEntry[]
}

export const MAX_COLLABOS = LIMITS.collabosPerBrowser

const walletSchema = z.object({
  /** active project */
  a: z.uuid().nullable(),
  /** [project id, session version, expiry in seconds] and, for a Managed entry, [..., member id, credential version] */
  w: z
    .array(
      z.union([
        z.tuple([z.uuid(), z.number().int().min(1), z.number().int()]),
        z.tuple([z.uuid(), z.number().int().min(1), z.number().int(), z.uuid(), z.number().int().min(1)]),
      ]),
    )
    .max(MAX_COLLABOS),
})

/** The format used before one browser could hold several Collabos: still honoured, so nobody is signed out by the upgrade. */
const legacySchema = z.object({
  p: z.uuid(),
  v: z.number().int().min(1),
  exp: z.number().int(),
})

export function emptyWallet(): Wallet {
  return { active: null, entries: [] }
}

function sign(payload: string): Buffer {
  return createHmac('sha256', getEnv().SESSION_SECRET).update(payload).digest()
}

/** `base64url(json).base64url(hmac)`: stateless and tamper-evident. */
export function signWallet(wallet: Wallet): string {
  const payload = Buffer.from(
    JSON.stringify({
      a: wallet.active,
      w: wallet.entries.map((entry) =>
        entry.memberId !== undefined && entry.credentialVersion !== undefined
          ? [entry.projectId, entry.version, Math.floor(entry.expiresAt / 1000), entry.memberId, entry.credentialVersion]
          : [entry.projectId, entry.version, Math.floor(entry.expiresAt / 1000)],
      ),
    }),
  ).toString('base64url')
  return `${payload}.${sign(payload).toString('base64url')}`
}

/**
 * The wallet inside a genuine token, or null if the token is forged, damaged or unreadable.
 * Expired entries are still returned (so a request can say "your access ended" rather than
 * "you were never signed in"); `withoutExpired` removes them.
 */
export function verifyWallet(token: string): Wallet | null {
  const [payload, signature, ...extra] = token.split('.')
  if (!payload || !signature || extra.length > 0) return null

  const given = Buffer.from(signature, 'base64url')
  const expected = sign(payload)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null

  let json: unknown
  try {
    json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }

  const current = walletSchema.safeParse(json)
  if (current.success) {
    const entries = current.data.w.map((tuple): WalletEntry => {
      const [projectId, version, seconds] = tuple
      const base = { projectId, version, expiresAt: seconds * 1000 }
      return tuple.length === 5 ? { ...base, memberId: tuple[3], credentialVersion: tuple[4] } : base
    })
    const active = entries.some((entry) => entry.projectId === current.data.a) ? current.data.a : null
    return { active, entries }
  }

  const legacy = legacySchema.safeParse(json)
  if (legacy.success) {
    const entry = { projectId: legacy.data.p, version: legacy.data.v, expiresAt: legacy.data.exp * 1000 }
    return { active: entry.projectId, entries: [entry] }
  }
  return null
}

export function withoutExpired(wallet: Wallet, nowMs = Date.now()): Wallet {
  const entries = wallet.entries.filter((entry) => entry.expiresAt > nowMs)
  const active = entries.some((entry) => entry.projectId === wallet.active) ? wallet.active : null
  return { active, entries }
}

/**
 * The Collabo was just entered (code, creation, new code): add it, or refresh it if it is
 * already there, with a new 30 days, make it the one in use, and put it first. A browser
 * holds a bounded number; beyond that the least recently used is forgotten.
 */
export function withCollabo(
  wallet: Wallet,
  projectId: string,
  version: number,
  nowMs = Date.now(),
  scope?: MemberScope,
): Wallet {
  const entry: WalletEntry = {
    projectId,
    version,
    expiresAt: nowMs + SESSION_TTL_SECONDS * 1000,
    ...(scope ? { memberId: scope.memberId, credentialVersion: scope.credentialVersion } : {}),
  }
  const rest = wallet.entries.filter((existing) => existing.projectId !== projectId)
  return { active: projectId, entries: [entry, ...rest].slice(0, MAX_COLLABOS) }
}

/** Make a Collabo already in the wallet the one in use. Its expiry and version are left exactly as they were. */
export function withActive(wallet: Wallet, projectId: string): Wallet {
  const entry = wallet.entries.find((existing) => existing.projectId === projectId)
  if (!entry) return wallet
  return { active: projectId, entries: [entry, ...wallet.entries.filter((other) => other !== entry)] }
}

/** Forget a Collabo on this browser. If it was the one in use, none is. */
export function withoutCollabo(wallet: Wallet, projectId: string): Wallet {
  return {
    active: wallet.active === projectId ? null : wallet.active,
    entries: wallet.entries.filter((entry) => entry.projectId !== projectId),
  }
}

export function readSessionCookie(request: Request): string | null {
  const header = request.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() === SESSION_COOKIE) return part.slice(separator + 1).trim()
  }
  return null
}

/** The wallet this request's cookie holds: empty when there is none, or when it cannot be trusted. */
export function readWallet(request: Request): Wallet {
  const token = readSessionCookie(request)
  return (token ? verifyWallet(token) : null) ?? emptyWallet()
}

function isSecureContext(request: Request): boolean {
  return process.env.NODE_ENV === 'production' || new URL(request.url).protocol === 'https:'
}

function cookie(value: string, maxAge: number, request: Request): string {
  const attributes = [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`]
  if (isSecureContext(request)) attributes.push('Secure')
  return attributes.join('; ')
}

/** HttpOnly (no script access), SameSite=Strict, and Secure in production. */
export function buildSessionCookie(wallet: Wallet, request: Request, nowMs = Date.now()): string {
  if (wallet.entries.length === 0) return buildClearedSessionCookie(request)
  const lastsUntil = Math.max(...wallet.entries.map((entry) => entry.expiresAt))
  const maxAge = Math.max(1, Math.floor((lastsUntil - nowMs) / 1000))
  return cookie(signWallet(wallet), maxAge, request)
}

export function buildClearedSessionCookie(request: Request): string {
  return cookie('', 0, request)
}
