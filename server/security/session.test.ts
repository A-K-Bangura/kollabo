import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildClearedSessionCookie,
  buildSessionCookie,
  emptyWallet,
  MAX_COLLABOS,
  readSessionCookie,
  readWallet,
  signWallet,
  verifyWallet,
  withActive,
  withCollabo,
  withoutCollabo,
  withoutExpired,
  type Wallet,
} from './session.js'

const A = '0b9d7f5e-2f1c-4d56-9c6f-6a3c1f0e8a11'
const B = '11111111-1111-4111-8111-111111111111'
const C = '22222222-2222-4222-8222-222222222222'
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Changes the signature so it decodes to DIFFERENT bytes. (The last base64url character of a 32-byte
 * signature carries only four significant bits, so replacing it can leave the decoded bytes
 * unchanged about one time in sixteen: tamper with the first character of the signature instead.)
 */
function tamperWithSignature(token: string): string {
  const dot = token.lastIndexOf('.')
  const first = token.charAt(dot + 1)
  return `${token.slice(0, dot + 1)}${first === 'A' ? 'B' : 'A'}${token.slice(dot + 2)}`
}

const sampleWallet = (): Wallet => withCollabo(withCollabo(emptyWallet(), A, 3), B, 1)

describe('session tokens', () => {
  it('round-trips every Collabo, its version, its expiry and which one is open', () => {
    const wallet = sampleWallet()
    const back = verifyWallet(signWallet(wallet))
    expect(back?.active).toBe(B)
    expect(back?.entries.map((entry) => [entry.projectId, entry.version])).toEqual([
      [B, 1],
      [A, 3],
    ])
    // Expiry survives to the second.
    expect(Math.floor(back!.entries[0]!.expiresAt / 1000)).toBe(Math.floor(wallet.entries[0]!.expiresAt / 1000))
  })

  it('rejects a token whose payload was edited to add or swap a Collabo', () => {
    const [, signature] = signWallet(withCollabo(emptyWallet(), A, 1)).split('.')
    const forged = Buffer.from(
      JSON.stringify({ a: B, w: [[B, 1, Math.floor(Date.now() / 1000) + 1000]] }),
    ).toString('base64url')
    expect(verifyWallet(`${forged}.${signature}`)).toBeNull()
  })

  it('rejects a tampered signature', () => {
    expect(verifyWallet(tamperWithSignature(signWallet(sampleWallet())))).toBeNull()
  })

  it('rejects a token signed with a different secret', () => {
    const payload = Buffer.from(
      JSON.stringify({ a: A, w: [[A, 1, Math.floor(Date.now() / 1000) + 1000]] }),
    ).toString('base64url')
    const signature = createHmac('sha256', 'some-other-secret-that-is-long-enough!!').update(payload).digest('base64url')
    expect(verifyWallet(`${payload}.${signature}`)).toBeNull()
  })

  it('rejects garbage without throwing', () => {
    for (const junk of ['', 'abc', '.', 'a.b.c', 'not-base64.!!!', '{}.{}']) {
      expect(verifyWallet(junk)).toBeNull()
    }
  })

  it('still honours a session issued before one browser could hold several Collabos', () => {
    // Exactly what the previous version signed: one project, its version, an expiry.
    const exp = Math.floor(Date.now() / 1000) + 1000
    const payload = Buffer.from(JSON.stringify({ p: A, v: 4, exp })).toString('base64url')
    const secret = process.env.SESSION_SECRET!
    const signature = createHmac('sha256', secret).update(payload).digest('base64url')

    const wallet = verifyWallet(`${payload}.${signature}`)
    expect(wallet).toEqual({ active: A, entries: [{ projectId: A, version: 4, expiresAt: exp * 1000 }] })
  })

  it('ignores an "open" Collabo that is not one of the entries', () => {
    const exp = Math.floor(Date.now() / 1000) + 1000
    const payload = Buffer.from(JSON.stringify({ a: C, w: [[A, 1, exp]] })).toString('base64url')
    const signature = createHmac('sha256', process.env.SESSION_SECRET!).update(payload).digest('base64url')
    expect(verifyWallet(`${payload}.${signature}`)?.active).toBeNull()
  })
})

describe('the set of Collabos in a browser', () => {
  it('opens a newly entered Collabo and puts it first', () => {
    const wallet = sampleWallet()
    expect(wallet.active).toBe(B)
    expect(wallet.entries.map((entry) => entry.projectId)).toEqual([B, A])
  })

  it('entering a code again refreshes that Collabo (new version, new 30 days) instead of duplicating it', () => {
    const now = Date.now()
    const first = withCollabo(emptyWallet(), A, 1, now)
    const later = withCollabo(withCollabo(first, B, 1, now), A, 2, now + 5 * DAY_MS)
    expect(later.entries).toHaveLength(2)
    expect(later.entries[0]).toMatchObject({ projectId: A, version: 2 })
    expect(later.entries[0]!.expiresAt).toBe(now + 35 * DAY_MS)
    expect(later.active).toBe(A)
  })

  it('switching changes which is open and the order, but never extends or alters an entry', () => {
    const wallet = sampleWallet()
    const switched = withActive(wallet, A)
    expect(switched.active).toBe(A)
    expect(switched.entries.map((entry) => entry.projectId)).toEqual([A, B])
    expect(switched.entries.find((entry) => entry.projectId === A)).toEqual(
      wallet.entries.find((entry) => entry.projectId === A),
    )
    // Not a Collabo it is in: nothing happens.
    expect(withActive(wallet, C)).toBe(wallet)
  })

  it('forgets one Collabo and leaves the others; forgetting the open one leaves none open', () => {
    const wallet = sampleWallet()
    const withoutA = withoutCollabo(wallet, A)
    expect(withoutA.entries.map((entry) => entry.projectId)).toEqual([B])
    expect(withoutA.active).toBe(B)
    const withoutB = withoutCollabo(wallet, B)
    expect(withoutB.active).toBeNull()
    expect(withoutB.entries.map((entry) => entry.projectId)).toEqual([A])
  })

  it('removes only entries that have expired, each on its own clock', () => {
    const now = Date.now()
    const wallet = withCollabo(withCollabo(emptyWallet(), A, 1, now), B, 1, now + 20 * DAY_MS)
    const later = withoutExpired(wallet, now + 31 * DAY_MS)
    expect(later.entries.map((entry) => entry.projectId)).toEqual([B])
    expect(later.active).toBe(B)
    expect(withoutExpired(wallet, now + 51 * DAY_MS)).toEqual(emptyWallet())
  })

  it('holds a bounded number, forgetting the least recently used, and still fits in a cookie', () => {
    let wallet = emptyWallet()
    const ids = Array.from({ length: MAX_COLLABOS + 5 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
    for (const id of ids) wallet = withCollabo(wallet, id, 9999)
    expect(wallet.entries).toHaveLength(MAX_COLLABOS)
    expect(wallet.entries[0]!.projectId).toBe(ids.at(-1))
    expect(wallet.entries.some((entry) => entry.projectId === ids[0])).toBe(false)

    const cookie = buildSessionCookie(wallet, new Request('https://collabo.test/'))
    // Browsers accept cookies up to 4096 bytes; stay comfortably inside.
    expect(cookie.length).toBeLessThan(3000)
    // And a signed token for a full set of 20 still verifies.
    expect(verifyWallet(signWallet(wallet))?.entries).toHaveLength(MAX_COLLABOS)
  })
})

describe('session cookie', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is HttpOnly, SameSite=Strict and scoped to the whole site', () => {
    const cookie = buildSessionCookie(sampleWallet(), new Request('https://collabo.test/api/session'))
    expect(cookie).toMatch(/^collabo_session=[^;]+\.[^;]+;/)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).toContain('Path=/')
    expect(cookie).toMatch(/Max-Age=\d+/)
  })

  it('lasts as long as the Collabo with the most time left', () => {
    const now = Date.now()
    const wallet = withCollabo(withCollabo(emptyWallet(), A, 1, now - 10 * DAY_MS), B, 1, now)
    const maxAge = Number(/Max-Age=(\d+)/.exec(buildSessionCookie(wallet, new Request('https://collabo.test/'), now))![1])
    expect(maxAge).toBe(30 * 24 * 60 * 60)
  })

  it('is Secure over https and always in production, but works on plain http locally', () => {
    const wallet = sampleWallet()
    expect(buildSessionCookie(wallet, new Request('https://collabo.test/'))).toContain('Secure')
    expect(buildSessionCookie(wallet, new Request('http://localhost:5173/'))).not.toContain('Secure')

    vi.stubEnv('NODE_ENV', 'production')
    expect(buildSessionCookie(wallet, new Request('http://internal/'))).toContain('Secure')
  })

  it('is a cleared cookie when no Collabo is left', () => {
    expect(buildSessionCookie(emptyWallet(), new Request('https://collabo.test/'))).toContain('Max-Age=0')
    const cleared = buildClearedSessionCookie(new Request('https://collabo.test/'))
    expect(cleared).toContain('collabo_session=;')
    expect(cleared).toContain('Max-Age=0')
  })

  it('is found among other cookies, and an untrustworthy one reads as an empty set', () => {
    const request = new Request('https://collabo.test/', {
      headers: { cookie: 'theme=dark; collabo_session=abc.def; other=1' },
    })
    expect(readSessionCookie(request)).toBe('abc.def')
    expect(readSessionCookie(new Request('https://collabo.test/'))).toBeNull()
    expect(readWallet(request)).toEqual(emptyWallet())
  })
})

describe('a Managed entry carries a signed member scope', () => {
  const M = '99999999-9999-4999-8999-999999999999'

  it('round-trips the member and credential epoch, next to ordinary entries', () => {
    const wallet = withCollabo(withCollabo(emptyWallet(), A, 3), B, 1, undefined, { memberId: M, credentialVersion: 4 })
    const read = verifyWallet(signWallet(wallet))!
    expect(read.entries.find((entry) => entry.projectId === B)).toMatchObject({ memberId: M, credentialVersion: 4 })
    expect(read.entries.find((entry) => entry.projectId === A)).not.toHaveProperty('memberId')
  })

  it('cannot be edited without the signature failing', () => {
    const token = signWallet(withCollabo(emptyWallet(), A, 1, undefined, { memberId: M, credentialVersion: 1 }))
    const [payload, signature] = token.split('.')
    const edited = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as { w: unknown[][] }
    edited.w[0]![3] = '00000000-0000-4000-8000-000000000000'
    expect(verifyWallet(`${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${signature}`)).toBeNull()
  })

  it('still reads a cookie made before Managed existed', () => {
    const old = Buffer.from(JSON.stringify({ a: A, w: [[A, 2, Math.floor((Date.now() + 1000 * 60 * 60) / 1000)]] })).toString('base64url')
    const signed = signWallet({ active: A, entries: [{ projectId: A, version: 2, expiresAt: Date.now() + 1000 * 60 * 60 }] })
    expect(signed.split('.')[0]).toBe(old)
    expect(verifyWallet(signed)!.entries[0]).toMatchObject({ projectId: A, version: 2 })
  })
})
