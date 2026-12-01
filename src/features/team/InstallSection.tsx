import { Download } from 'lucide-react'
import { IosInstallSteps } from '@/components/layout/InstallBanner'
import { Button } from '@/components/ui/Button'
import { useInstall } from '@/lib/install'

/** A permanent place to install the app from, for anyone who dismissed the banner. Shown only where installing is possible. */
export function InstallSection() {
  const install = useInstall()
  if (!install.available) return null

  return (
    <section aria-labelledby="install-heading" className="mb-8">
      <h2 id="install-heading" className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
        Collabo app
      </h2>
      <div className="rounded-2xl border border-line bg-surface p-4">
        <p className="text-[15px]">Open Collabo like an app, from your home screen or desktop.</p>
        {install.canPrompt ? (
          <Button className="mt-3" variant="secondary" onClick={() => void install.prompt()}>
            <Download className="size-4" aria-hidden />
            Install Collabo
          </Button>
        ) : (
          <p className="mt-2 text-sm text-muted">
            <IosInstallSteps />
          </p>
        )}
      </div>
    </section>
  )
}
