import { ownerSecretProblem } from '@shared/owner-secret'

/** The problem with a new owner secret, or null: the form is ready to send once this is null. */
export function newSecretProblem(secret: string, confirm: string): string | null {
  return ownerSecretProblem(secret) ?? (secret === confirm ? null : 'These two don’t match')
}
