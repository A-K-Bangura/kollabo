import { Plus, KeyRound } from 'lucide-react'
import { Link } from 'react-router'
import { Sheet } from '@/components/ui/Dialog'
import { buttonStyles } from '@/components/ui/buttonStyles'
import { ErrorState, Skeleton } from '@/components/ui/feedback'
import { CollaboList } from './CollaboList'
import { useCollabosQuery, useSwitchCollabo } from './hooks'

interface CollaboSwitcherProps {
  open: boolean
  onClose: () => void
}

/** The "move to another Collabo" sheet: tap a name and you are in, no code. */
export function CollaboSwitcher({ open, onClose }: CollaboSwitcherProps) {
  // Only asked for while the sheet is open: the list is looked at, not polled.
  const collabos = useCollabosQuery(open)
  const switchTo = useSwitchCollabo()

  return (
    <Sheet open={open} onClose={onClose} title="Your Collabos">
      <div className="flex flex-col gap-5">
        <p className="text-[15px] text-muted">
          The Collabos you’ve joined on this device. Tap one to open it: no code needed.
        </p>

        {collabos.isPending && (
          <div role="status" aria-label="Loading your Collabos" className="space-y-2">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        )}
        {collabos.isError && (
          <ErrorState message={collabos.error.message} onRetry={() => void collabos.refetch()} />
        )}
        {collabos.isSuccess && (
          <CollaboList
            label="Your Collabos"
            collabos={collabos.data.collabos}
            activeId={collabos.data.activeProjectId}
            pendingId={switchTo.isPending ? (switchTo.variables ?? null) : null}
            onSelect={(id) => {
              // Already inside it: just close.
              if (id === collabos.data.activeProjectId) return onClose()
              switchTo.mutate(id, { onSuccess: onClose })
            }}
          />
        )}

        <div className="flex flex-col gap-2 border-t border-line pt-5">
          <Link to="/collabos" className={buttonStyles('secondary')}>
            <KeyRound className="size-4" aria-hidden />
            Join another Collabo with a code
          </Link>
          <Link to="/new" className={buttonStyles('ghost')}>
            <Plus className="size-4" aria-hidden />
            Create a new Collabo
          </Link>
        </div>

        <p className="text-sm text-muted">
          This list is kept in this browser only, so it won’t follow you to another device. On a
          shared device, remove the Collabos you don’t want others to open.
        </p>
      </div>
    </Sheet>
  )
}
