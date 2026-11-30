/*
 * Collabo's service worker. It exists to make the app installable and to open the app
 * shell without a network. It deliberately does NOT cache anything from /api: task data
 * is private to a team (and can sit on a shared phone), and Collabo's promise is that what
 * you see is what you last refreshed, never a silently stale copy. Offline, the app opens
 * and says plainly that it can't reach Collabo.
 *
 * `build-sw.ts` replaces the two placeholders below at build time, so this file is
 * valid JavaScript on its own and the generated one is byte-for-byte this plus two values.
 */
const VERSION = '__VERSION__'
const PRECACHE = ['__PRECACHE__']

const CACHE_PREFIX = 'collabo-shell-'
const CACHE = `${CACHE_PREFIX}${VERSION}`
const SHELL = '/index.html'
/** How long a navigation waits for the network before opening the cached shell instead. */
const NAVIGATION_TIMEOUT_MS = 4000

self.addEventListener('install', (event) => {
  // addAll is all-or-nothing: if any file can't be fetched the install fails, and the
  // previous version (if any) simply keeps running. No skipWaiting here on purpose: a new
  // version waits until the person agrees to reload (see src/lib/registerServiceWorker.ts),
  // so a page is never swapped out from under someone in the middle of editing.
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))),
    ),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys()
      await Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE)
          .map((name) => caches.delete(name)),
      )
      // Let a first-time install take over the page that registered it, so the app is
      // available offline straight away.
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting()
})

/** Never touches data, other origins, or anything that isn't a plain GET. */
function shouldHandle(request) {
  if (request.method !== 'GET') return false
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return false
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return false
  return true
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (!shouldHandle(request)) return

  if (request.mode === 'navigate') {
    event.respondWith(openPage(request))
    return
  }
  event.respondWith(staticFile(request))
})

/** The app is a single page: online, ask the server; offline (or very slow), open the cached shell. */
async function openPage(request) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS)
  try {
    return await fetch(request, { signal: controller.signal })
  } catch {
    const cached = await (await caches.open(CACHE)).match(SHELL)
    return cached || Response.error()
  } finally {
    clearTimeout(timer)
  }
}

/** Built files have content-hashed names, so a cached copy is never stale: use it first. */
async function staticFile(request) {
  const cache = await caches.open(CACHE)
  const cached = await cache.match(request)
  if (cached) return cached

  const response = await fetch(request)
  // Remember files fetched later (such as the lazy-loaded admin area) for offline use.
  if (response.ok && response.type === 'basic' && new URL(request.url).pathname.startsWith('/assets/')) {
    await cache.put(request, response.clone())
  }
  return response
}
