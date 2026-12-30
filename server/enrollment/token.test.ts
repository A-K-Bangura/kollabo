import { describe, expect, it } from 'vitest'
import { macMatches, makeToken, newLinkKey, splitToken } from './token.js'
import { openCode, sealCode } from './seal.js'

const PROJECT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

describe('the public link token', () => {
  it('is two unguessable halves, and only the pair verifies', () => {
    const key = newLinkKey()
    expect(key).toMatch(/^[A-Za-z0-9_-]{22}$/)
    const token = makeToken(PROJECT, key)
    const parts = splitToken(token)!
    expect(parts.key).toBe(key)
    expect(macMatches(PROJECT, parts.key, parts.mac)).toBe(true)
    // The same key under another Collabo, or with a changed mac, is nothing.
    expect(macMatches(OTHER, parts.key, parts.mac)).toBe(false)
    expect(macMatches(PROJECT, parts.key, 'A'.repeat(22))).toBe(false)
    expect(macMatches(PROJECT, newLinkKey(), parts.mac)).toBe(false)
  })

  it('is different every time, and the same for the same key (so the owner can always copy it)', () => {
    const keys = new Set(Array.from({ length: 200 }, () => newLinkKey()))
    expect(keys.size).toBe(200)
    const key = newLinkKey()
    expect(makeToken(PROJECT, key)).toBe(makeToken(PROJECT, key))
  })

  it.each(['', '.', 'a.b', 'a'.repeat(22), `${'a'.repeat(22)}.`, `.${'a'.repeat(22)}`, `${'a'.repeat(22)}.${'b'.repeat(22)}.${'c'.repeat(22)}`, `${'a'.repeat(21)}!.${'b'.repeat(22)}`, `${'a'.repeat(23)}.${'b'.repeat(22)}`])(
    'rejects the malformed %j without looking anything up',
    (token) => {
      expect(splitToken(token)).toBeNull()
    },
  )
})

describe('the sealed copy of a code for an interrupted sign-up', () => {
  const code = 'K7QM2-XPA9W-TH4RJ-8DNCE'
  const attemptId = '33333333-3333-4333-8333-333333333333'
  const secret = 'S'.repeat(32)

  it('opens only with the sign-up’s own secret and id', () => {
    const sealed = sealCode(code, attemptId, secret)
    expect(sealed).not.toContain(code)
    expect(openCode(sealed, attemptId, secret)).toBe(code)
    expect(openCode(sealed, attemptId, 'T'.repeat(32))).toBeNull()
    expect(openCode(sealed, '44444444-4444-4444-8444-444444444444', secret)).toBeNull()
  })

  it('is not deterministic, and any tampering or truncation is refused, never decoded to nonsense', () => {
    expect(sealCode(code, attemptId, secret)).not.toBe(sealCode(code, attemptId, secret))
    const sealed = sealCode(code, attemptId, secret)
    const raw = Buffer.from(sealed, 'base64url')
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1
    expect(openCode(raw.toString('base64url'), attemptId, secret)).toBeNull()
    for (const junk of ['', 'abc', sealed.slice(0, 10), '!!!']) expect(openCode(junk, attemptId, secret)).toBeNull()
  })
})
