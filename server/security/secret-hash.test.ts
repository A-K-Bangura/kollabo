import { afterEach, describe, expect, it } from 'vitest'
import {
  hashSecret,
  PRODUCTION_SECRET_COST,
  enableCheapSecretHashingForTests,
  enableProductionSecretHashingForTests,
  verifyAgainstNothing,
  verifySecret,
} from './secret-hash.js'
import { generateOneTimeSecret, generateOtp, hashOneTimeSecret, hashesMatch, keyedHash } from './tokens.js'

afterEach(() => enableCheapSecretHashingForTests())

describe('owner secret hashing (Argon2id)', () => {
  it('verifies the right secret and rejects a wrong one', async () => {
    const hash = await hashSecret('correct horse battery staple')
    expect(await verifySecret('correct horse battery staple', hash)).toBe(true)
    expect(await verifySecret('correct horse battery stapl', hash)).toBe(false)
    expect(await verifySecret('', hash)).toBe(false)
  })

  it('uses a different random salt every time, so equal secrets never share a hash', async () => {
    const [a, b] = await Promise.all([hashSecret('12345678901'), hashSecret('12345678901')])
    expect(a).not.toBe(b)
    expect(await verifySecret('12345678901', a)).toBe(true)
    expect(await verifySecret('12345678901', b)).toBe(true)
  })

  it('never contains the secret and forgives only normalisation (case still matters)', async () => {
    const hash = await hashSecret('  Pa55-phrase-long-enough  ')
    expect(hash).not.toContain('phrase')
    expect(await verifySecret('Pa55-phrase-long-enough', hash)).toBe(true)
    expect(await verifySecret('pa55-phrase-long-enough', hash)).toBe(false)
  })

  it('records its own parameters, so the cost can be raised later; production uses the OWASP minimum', async () => {
    enableProductionSecretHashingForTests()
    const hash = await hashSecret('a-sufficiently-long-passphrase')
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
    expect(PRODUCTION_SECRET_COST).toEqual({ m: 19456, t: 2, p: 1 })
    // A hash made at one cost still verifies after the configured cost changes.
    enableCheapSecretHashingForTests()
    expect(await verifySecret('a-sufficiently-long-passphrase', hash)).toBe(true)
  })

  it('treats malformed or dangerous stored values as a failed check, never an exception', async () => {
    expect(await verifySecret('x', 'not-a-hash')).toBe(false)
    expect(await verifySecret('x', '$argon2id$v=19$m=99999999,t=2,p=1$AAAA$AAAA')).toBe(false)
    expect(await verifySecret('x', '$argon2id$v=19$m=8,t=1,p=1$AAAA$AAAA')).toBe(false)
  })

  it('spends comparable effort when there is no secret to compare against', async () => {
    expect(await verifyAgainstNothing('anything at all')).toBe(false)
  })
})

describe('keyed hashes and one-time secrets', () => {
  it('derives different hashes per purpose, so a hash from one use cannot be replayed as another', () => {
    const a = keyedHash('ownership-transfer', 'K7QM2-XPA9W-TH4RJ-8DNCE')
    const b = keyedHash('owner-setup', 'K7QM2-XPA9W-TH4RJ-8DNCE')
    expect(a).toMatch(/^[0-9a-f]{64}$/)
    expect(a).not.toBe(b)
    expect(hashesMatch(a, a)).toBe(true)
    expect(hashesMatch(a, b)).toBe(false)
  })

  it('generates well-formed, unique, unambiguous secrets', () => {
    const seen = new Set<string>()
    for (let index = 0; index < 200; index += 1) {
      const secret = generateOneTimeSecret()
      expect(secret).toMatch(/^[2-9A-HJKMNP-Z]{5}(-[2-9A-HJKMNP-Z]{5}){3}$/)
      seen.add(secret)
    }
    expect(seen.size).toBe(200)
  })

  it('hashes the same secret however it was typed, and refuses things that are not secrets', () => {
    const secret = generateOneTimeSecret()
    const hash = hashOneTimeSecret('ownership-transfer', secret)
    expect(hash).not.toBeNull()
    expect(hashOneTimeSecret('ownership-transfer', secret.toLowerCase().replaceAll('-', ' '))).toBe(hash)
    expect(hashOneTimeSecret('ownership-transfer', 'too short')).toBeNull()
  })

  it('makes six-digit codes, keeping leading zeros', () => {
    for (let index = 0; index < 100; index += 1) expect(generateOtp()).toMatch(/^\d{6}$/)
  })
})
