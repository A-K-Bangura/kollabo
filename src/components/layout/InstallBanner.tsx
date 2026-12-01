import { Download, Share } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { LogoMark } from '@/components/ui/Logo'
import { cn } from '@/lib/cn'
import { useInstall } from '@/lib/install'

/** The iPhone/iPad steps, since Safari offers no install button we could trigger. */
export function IosInstallSteps() {
  return (
    <>
      Tap{' '}
      <span className="inline-flex translate-y-0.5 items-center gap-1 font-medium text-ink">
        <Share className="size-4" aria-hidden />
        Share
      </span>
      , then <strong className="font-medium text-ink">Add to Home Screen</strong>.
    </>
  )
}

/**
 * A quiet, dismissible offer to install Collabo as an app. It appears only where installing
 * is possible and the app isn't already installed, and "Not now" silences it for two weeks.
 * (The Team page keeps a permanent way to install for anyone who dismissed it.)
 */
export function InstallBanner({ className }: { className?: string }) {
  const install = useInstall()
  if (!install.shouldOffer) return null

  return (
    <section
      aria-label="Install Collabo"
      className={cn('flex items-start gap-3 rounded-2xl border border-line bg-surface p-4', className)}
    >
      <LogoMark className="size-9 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="text-base font-medium">Install Collabo</p>
        <p className="mt-0.5 text-sm text-muted">
          {install.canPrompt ? (
            'Add it to your home screen or desktop to open it like an app.'
          ) : (
            <>
              Add it to your home screen to open it like an app. <IosInstallSteps />
            </>
          )}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {install.canPrompt && (
            <Button size="sm" onClick={() => void install.prompt()}>
              <Download className="size-4" aria-hidden />
              Install
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={install.snooze}>
            Not now
          </Button>
        </div>
      </div>
    </section>
  )
}
