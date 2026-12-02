import type { OwnerAction } from '@shared/constants'
import { useState, type ReactNode } from 'react'
import { PromptDialog } from '@/components/ui/Dialog'
import { InlineAlert } from '@/components/ui/feedback'
import { TextField } from '@/components/ui/fields'
import { useProjectScope } from '@/features/scope/useScope'
import { ownerApi } from '@/lib/api'

interface Props {
  open: boolean
  onClose: () => void
  /** What the PIN is being asked for: a proof is good for this one action only. */
  action: OwnerAction
  title: string
  description?: string
  confirmLabel: string
  confirmDisabled?: boolean
  /** Extra fields shown above the PIN (who to hand over to, what to change). */
  children?: ReactNode
  /** Runs with a fresh single-use proof. Throw to show the problem in the dialog. */
  onProven: (proof: string) => Promise<void>
}

/**
 * Asks for the owner's PIN or passphrase, trades it for a proof that is good for ONE action and
 * a few minutes, and hands that proof to the action. Nothing is remembered: the next sensitive
 * action asks again. Choosing the owner's name is not enough; this is what makes it the owner.
 */
export function OwnerPinDialog({ open, onClose, action, title, description, confirmLabel, confirmDisabled, children, onProven }: Props) {
  const { me } = useProjectScope()
  const [secret, setSecret] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const close = () => {
    setSecret('')
    setError(null)
    onClose()
  }

  const submit = async () => {
    if (!me) return
    setBusy(true)
    setError(null)
    try {
      const { proof } = await ownerApi.verify(me.id, action, secret)
      await onProven(proof)
      setSecret('')
      onClose()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Something went wrong. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <PromptDialog
      open={open}
      onClose={close}
      title={title}
      {...(description ? { description } : {})}
      confirmLabel={confirmLabel}
      confirmDisabled={secret.length === 0 || confirmDisabled === true}
      loading={busy}
      onConfirm={() => void submit()}
    >
      {children}
      <TextField
        label="Owner PIN or passphrase"
        type="password"
        autoComplete="current-password"
        value={secret}
        onChange={(event) => setSecret(event.target.value)}
        autoFocus
      />
      {error && <InlineAlert>{error}</InlineAlert>}
    </PromptDialog>
  )
}
