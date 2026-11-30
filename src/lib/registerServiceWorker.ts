import { toast } from 'sonner'

/**
 * Registers the service worker (production only) and asks before switching to a new
 * version. A new version is never applied silently: reloading could throw away a form
 * someone is in the middle of filling in, so they choose when.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return

  // Only reload for an update, not for the very first install taking control of the page.
  const hadController = navigator.serviceWorker.controller !== null
  let reloading = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return
    reloading = true
    window.location.reload()
  })

  const announce = (worker: ServiceWorker) =>
    toast('A new version of Collabo is ready.', {
      id: 'app-update',
      duration: Infinity,
      action: { label: 'Reload', onClick: () => worker.postMessage({ type: 'SKIP_WAITING' }) },
    })

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((registration) => {
        if (registration.waiting && navigator.serviceWorker.controller)
          announce(registration.waiting)

        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          installing?.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller)
              announce(installing)
          })
        })

        // Installed apps stay open for days: look for a new version whenever the app comes back to the front.
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible')
            void registration.update().catch(() => undefined)
        })
      })
      .catch(() => {
        // Not being installable or available offline is not worth bothering anyone about.
      })
  })
}
