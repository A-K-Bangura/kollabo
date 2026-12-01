import { useState, type ReactNode } from 'react'
import { PromptDialog } from '@/components/ui/Dialog'
import { InlineAlert } from '@/components/ui/feedback'
import { TextAreaField } from '@/components/ui/fields'

interface Props {
  open: boolean
  onClose: () => void
  title: string
  description?: string
  confirmLabel: string
  danger?: boolean
  /** Extra fields shown above the reason (which member, what to change). */
  children?: ReactNode
  confirmDisabled?: boolean
  /** Runs with the reason. Throw to show the problem in the dialog. */
  onConfirm: (reason: string) => Promise<void>
}

/** Every privileged action asks why. The reason is recorded in the audit log under the administrator's name. */
export function ReasonPrompt({ open, onClose, title, description, confirmLabel, danger, children, confirmDisabled, onConfirm }: Props) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = () => {
    setReason('')
    setError(null)
    onClose()
  }
  return (
    <PromptDialog
      open={open}
      onClose={close}
      title={title}
      {...(description ? { description } : {})}
      confirmLabel={confirmLabel}
      confirmVariant={danger ? 'danger' : 'primary'}
      confirmDisabled={reason.trim().length < 3 || confirmDisabled === true}
      loading={busy}
      onConfirm={() => {
        setBusy(true)
        setError(null)
        onConfirm(reason.trim())
          .then(() => {
            setReason('')
            onClose()
          })
          .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : 'Something went wrong.'))
          .finally(() => setBusy(false))
      }}
    >
      {children}
      <TextAreaField label="Reason (recorded in the audit log)" rows={2} value={reason} onChange={(event) => setReason(event.target.value)} />
      {error && <InlineAlert>{error}</InlineAlert>}
    </PromptDialog>
  )
}
