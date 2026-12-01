import { ownerSecretProblem } from '@shared/owner-secret'
import { TextField } from '@/components/ui/fields'

interface Props {
  secret: string
  confirm: string
  onSecret: (value: string) => void
  onConfirm: (value: string) => void
  label?: string
}

/** Choose a new owner PIN or passphrase, typed twice (it can never be shown or recovered). */
export function NewSecretFields({ secret, confirm, onSecret, onConfirm, label = 'New PIN or passphrase' }: Props) {
  const problem = secret ? ownerSecretProblem(secret) : null
  return (
    <>
      <TextField
        label={label}
        type="password"
        autoComplete="new-password"
        value={secret}
        onChange={(event) => onSecret(event.target.value)}
        error={problem ?? undefined}
        hint="A PIN of 8+ digits, or a passphrase of 12+ characters. It can’t be shown again."
      />
      <TextField
        label="Type it again"
        type="password"
        autoComplete="new-password"
        value={confirm}
        onChange={(event) => onConfirm(event.target.value)}
        error={confirm && secret !== confirm ? 'These two don’t match' : undefined}
      />
    </>
  )
}
