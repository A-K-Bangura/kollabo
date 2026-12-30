import { CODE_EXAMPLE, formatAccessCodeInput, normalizeAccessCode } from '@shared/access-code'
import { formatOneTimeSecretInput, normalizeOneTimeSecret, SECRET_EXAMPLE, SECRET_LENGTH } from '@shared/one-time-secret'

/**
 * The front door takes two kinds of code and tells them apart by length: a Collaborative Collabo's shared code
 * (twelve characters, `K7QM-2XPA-9WTH`) and a Managed member's personal access code (twenty, `K7QM2-XPA9W-TH4RJ-8DNCE`).
 */
export const ANY_CODE_EXAMPLE = `${CODE_EXAMPLE}  or  ${SECRET_EXAMPLE}`

/** Live-formats what is typed or pasted: grouped in fours up to twelve characters, in fives beyond that. */
export function formatAnyCodeInput(input: string): string {
  const compact = input.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, SECRET_LENGTH)
  return compact.length > 12 ? formatOneTimeSecretInput(compact) : formatAccessCodeInput(compact)
}

/** The canonical form of either kind, or null if it is neither. */
export function normalizeAnyCode(input: string): string | null {
  return normalizeAccessCode(input) ?? normalizeOneTimeSecret(input)
}
