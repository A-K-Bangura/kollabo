import { Plus } from 'lucide-react'
import { Link, Navigate } from 'react-router'
import { InstallBanner } from '@/components/layout/InstallBanner'
import { buttonStyles } from '@/components/ui/buttonStyles'
import { FullScreenLoading } from '@/components/ui/feedback'
import { LogoMark } from '@/components/ui/Logo'
import { CollaboList } from '@/features/collabos/CollaboList'
import { useCollabosQuery, useSwitchCollabo } from '@/features/collabos/hooks'
import { useProjectQuery } from '@/features/session/hooks'
import { isSuspendedError } from '@/lib/api'
import { CodeEntryForm } from './CodeEntryForm'

/** The front door: tap a Collabo you've joined, enter a code, or start a new one. Nothing else. */
export function LandingPage() {
  const project = useProjectQuery()
  // Only needed when nobody is inside a Collabo: signed-in people go straight past this page.
  const collabos = useCollabosQuery(project.isError && !isSuspendedError(project.error))
  const switchTo = useSwitchCollabo()

  // Already inside a Collabo on this browser: carry straight on.
  if (project.isSuccess) return <Navigate to="/today" replace />
  if (project.isError && isSuspendedError(project.error)) return <Navigate to="/suspended" replace />
  if (project.isPending) return <FullScreenLoading />

  const joined = collabos.data?.collabos ?? []

  return (
    <main className="grid min-h-dvh place-items-center px-6 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-10 flex flex-col items-center text-center">
          <LogoMark className="mb-4 size-12" />
          <h1 className="text-3xl font-semibold uppercase tracking-[0.28em]">Collabo</h1>
          <p className="mt-2 text-lg text-muted">Easy collaboration with men you trust</p>
        </div>

        {joined.length > 0 && (
          <section aria-labelledby="joined-heading" className="mb-8">
            <h2 id="joined-heading" className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
              Your Collabos
            </h2>
            <CollaboList
              label="Your Collabos"
              collabos={joined}
              activeId={null}
              pendingId={switchTo.isPending ? (switchTo.variables ?? null) : null}
              onSelect={(id) => switchTo.mutate(id)}
            />
            <p className="mt-2 text-sm text-muted">Tap one to open it. No code needed on this device.</p>
          </section>
        )}

        <CodeEntryForm />

        <div className="my-6 flex items-center gap-3 text-sm text-muted" aria-hidden>
          <span className="h-px flex-1 bg-line" />
          or
          <span className="h-px flex-1 bg-line" />
        </div>

        <Link to="/new" className={buttonStyles('secondary', 'lg', 'w-full')}>
          <Plus className="size-5" aria-hidden />
          Create a Collabo
        </Link>

        <InstallBanner className="mt-8" />
      </div>
    </main>
  )
}
