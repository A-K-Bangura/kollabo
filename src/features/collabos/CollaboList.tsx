import type { CollaboDto } from '@shared/types'
import { Check, X } from 'lucide-react'
import { useState } from 'react'
import { Avatar } from '@/components/ui/Avatar'
import { IconButton } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/Dialog'
import { cn } from '@/lib/cn'
import { useForgetCollabo } from './hooks'

interface CollaboListProps {
  collabos: readonly CollaboDto[]
  /** The Collabo this browser is inside right now, if any. */
  activeId: string | null
  /** Tapping a Collabo. Receives its id. */
  onSelect: (id: string) => void
  /** The id being switched to, so its row can show it is working. */
  pendingId?: string | null
  label: string
}

/**
 * The Collabos this browser has joined. One tap on a name opens it (no code); the small ✕
 * only forgets it on this device, after asking. Names only: a code is never shown here,
 * because the server does not keep it in a form that could be.
 */
export function CollaboList({ collabos, activeId, onSelect, pendingId = null, label }: CollaboListProps) {
  const forget = useForgetCollabo()
  const [removing, setRemoving] = useState<CollaboDto | null>(null)

  return (
    <>
      <ul
        aria-label={label}
        className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface"
      >
        {collabos.map((collabo) => {
          const current = collabo.id === activeId
          return (
            <li key={collabo.id} className="flex items-center gap-1 pr-2">
              <button
                type="button"
                onClick={() => onSelect(collabo.id)}
                disabled={pendingId !== null}
                aria-current={current ? 'true' : undefined}
                className={cn(
                  'flex min-h-14 min-w-0 flex-1 items-center gap-3 px-4 py-2 text-left transition',
                  'hover:bg-raised/60 disabled:opacity-60',
                  pendingId === collabo.id && 'animate-pulse',
                )}
              >
                <Avatar name={collabo.name} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-base font-medium">{collabo.name}</span>
                  {collabo.status === 'suspended' && (
                    <span className="block text-sm text-warn">Paused by an administrator</span>
                  )}
                </span>
                {current && (
                  <span className="flex items-center gap-1 text-sm font-medium text-accent">
                    <Check className="size-4" aria-hidden />
                    Open
                  </span>
                )}
              </button>
              <IconButton
                label={`Remove ${collabo.name} from this device`}
                onClick={() => setRemoving(collabo)}
                disabled={pendingId !== null}
              >
                <X className="size-5" aria-hidden />
              </IconButton>
            </li>
          )
        })}
      </ul>

      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={removing ? `Remove ${removing.name} from this device?` : ''}
        description="This only forgets it on this device. The Collabo and its tasks are untouched, and its code gets you back in."
        confirmLabel="Remove"
        loading={forget.isPending}
        onConfirm={() => {
          if (!removing) return
          forget.mutate(
            { projectId: removing.id, name: removing.name, wasOpen: removing.id === activeId },
            { onSettled: () => setRemoving(null) },
          )
        }}
      />
    </>
  )
}
