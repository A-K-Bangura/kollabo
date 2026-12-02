import { CODE_ALPHABET } from './access-code.js'

/**
 * Single-use secrets that are handed from one person to another in private: the acceptance
 * secret of an ownership transfer, and the setup secret an administrator issues. They look like
 * `K7QM2-XPA9W-TH4RJ-8DNCE`: twenty characters from the same look-alike-free alphabet as access
 * codes, about 99 bits of entropy, so guessing is hopeless even before attempt limits.
 */
export const SECRET_GROUPS = 4
export const SECRET_GROUP_LENGTH = 5
export const SECRET_LENGTH = SECRET_GROUPS * SECRET_GROUP_LENGTH
export const SECRET_ALPHABET = CODE_ALPHABET
export const SECRET_EXAMPLE = 'K7QM2-XPA9W-TH4RJ-8DNCE'

const SEPARATORS = /[\s\-_.]/g
const VALID_COMPACT = new RegExp(`^[${SECRET_ALPHABET}]{${SECRET_LENGTH}}$`)

function group(compact: string): string {
  const groups: string[] = []
  for (let index = 0; index < compact.length; index += SECRET_GROUP_LENGTH) {
    groups.push(compact.slice(index, index + SECRET_GROUP_LENGTH))
  }
  return groups.join('-')
}

/** Canonicalises what was typed or pasted (case, spaces and dashes are forgiven), or null if it is not well formed. */
export function normalizeOneTimeSecret(input: string): string | null {
  const compact = input.toUpperCase().replace(SEPARATORS, '')
  return VALID_COMPACT.test(compact) ? group(compact) : null
}

/** Live-formats the field while typing. */
export function formatOneTimeSecretInput(input: string): string {
  return group(
    input
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, SECRET_LENGTH),
  )
}
