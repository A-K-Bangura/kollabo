import { describe, expect, it } from 'vitest'
import { normalizeOwnerSecret, ownerSecretProblem } from './owner-secret.js'
import { normalizeOneTimeSecret } from './one-time-secret.js'

describe('owner secret policy', () => {
  it.each(['48271936', '9051827364', 'correct horse battery staple', 'Tr0ub4dor&3-long-one'])(
    'accepts %s',
    (secret) => expect(ownerSecretProblem(secret)).toBeNull(),
  )

  it.each([
    ['1234567', 'short PIN'],
    ['11111111', 'repeated digits'],
    ['12345678', 'counting up'],
    ['98765432', 'counting down'],
    ['elevenchars', 'under 12 characters'],
    ['aaaaaaaaaaaaaaaa', 'one repeated letter'],
    ['x'.repeat(200), 'over the maximum'],
  ])('rejects %s (%s)', (secret) => {
    expect(ownerSecretProblem(secret)).not.toBeNull()
  })

  it('refuses the most obvious passphrases even when long enough', () => {
    expect(ownerSecretProblem('administrator')).not.toBeNull()
    expect(ownerSecretProblem('P-a-s-s-w-o-r-d')).not.toBeNull()
  })

  it('compares what people see, not how it was encoded', () => {
    expect(normalizeOwnerSecret('  secret-phrase-1  ')).toBe('secret-phrase-1')
    // Full-width digits become ordinary digits, so the same PIN typed on another keyboard matches.
    expect(normalizeOwnerSecret('４８２７１９３６')).toBe('48271936')
  })
})

describe('one-time secrets', () => {
  it('forgives case, spaces and dashes and rejects anything else', () => {
    expect(normalizeOneTimeSecret('k7qm2 xpa9w-th4rj_8dnce')).toBe('K7QM2-XPA9W-TH4RJ-8DNCE')
    expect(normalizeOneTimeSecret('K7QM2-XPA9W-TH4RJ')).toBeNull()
    expect(normalizeOneTimeSecret('K7QM2-XPA9W-TH4RJ-8DNC0')).toBeNull() // 0 is not in the alphabet
  })
})
