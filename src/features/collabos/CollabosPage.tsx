import { ArrowLeft, Plus } from 'lucide-react'
import { Link } from 'react-router'
import { buttonStyles } from '@/components/ui/buttonStyles'
import { ErrorState, Skeleton } from '@/components/ui/feedback'
import { LogoMark } from '@/components/ui/Logo'
import { CodeEntryForm } from '@/features/landing/CodeEntryForm'
import { CollaboList } from './CollaboList'
import { useCollabosQuery, useSwitchCollabo } from './hooks'

/**
 * Everything about moving between Collabos in one place: switch with a tap, join another
 * with a code, or start a new one. It works whether or not a Collabo is open (and whether
 * or not the open one is paused), which is why it is its own page and not part of the app.
 */
export function CollabosPage() {
  const collabos = useCollabosQuery()
  const switchTo = useSwitchCollabo()
  const activeName = collabos.data?.collabos.find((collabo) => collabo.id === collabos.data.activeProjectId)
  const joined = collabos.data?.collabos ?? []

  return (
    <main className="mx-auto min-h-dvh w-full max-w-md px-6 py-8">
      <Link
        to="/"
        className="-ml-2 mb-6 inline-flex h-10 items-center gap-1.5 rounded-lg px-2 text-[15px] text-muted hover:bg-raised hover:text-ink"
      >
        <ArrowLeft className="size-4" aria-hidden />
        {activeName ? `Back to ${activeName.name}` : 'Back'}
      </Link>

      <div className="mb-6 flex items-center gap-3">
        <LogoMark className="size-9" />
        <h1 className="text-2xl font-semibold tracking-tight">Your Collabos</h1>
      </div>

      {collabos.isPending && (
        <div role="status" aria-label="Loading your Collabos" className="space-y-2">
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
        </div>
      )}
      {collabos.isError && <ErrorState message={collabos.error.message} onRetry={() => void collabos.refetch()} />}

      {collabos.isSuccess && (
        <section aria-labelledby="joined-heading" className="mb-10">
          <h2 id="joined-heading" className="sr-only">
            Collabos on this device
          </h2>
          {joined.length > 0 ? (
            <>
              <CollaboList
                label="Collabos on this device"
                collabos={joined}
                activeId={collabos.data.activeProjectId}
                pendingId={switchTo.isPending ? (switchTo.variables ?? null) : null}
                onSelect={(id) => switchTo.mutate(id)}
              />
              <p className="mt-2 text-sm text-muted">
                Tap one to open it. This list is kept in this browser only, so it won’t follow you to
                another device.
              </p>
            </>
          ) : (
            <p className="text-[15px] text-muted">
              You haven’t joined a Collabo on this device yet. Enter a code below.
            </p>
          )}
        </section>
      )}

      <section aria-labelledby="join-heading">
        <h2 id="join-heading" className="mb-3 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
          Join another Collabo
        </h2>
        <CodeEntryForm buttonLabel="Join Collabo" />
      </section>

      <Link to="/new" className={buttonStyles('secondary', 'lg', 'mt-6 w-full')}>
        <Plus className="size-5" aria-hidden />
        Create a new Collabo
      </Link>
    </main>
  )
}
