import { useSyncExternalStore } from 'react'

/**
 * Helping people install Collabo. Browsers don't announce installability on their own: Chrome
 * hands the page a `beforeinstallprompt` event and only shows a small icon in the address bar
 * (or an "Install app" menu item), and Safari on iPhone never offers anything: people have to
 * know to use Share -> Add to Home Screen. So the app offers it itself, once, politely.
 */

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const SNOOZE_KEY = 'collabo:install-snoozed'
/** After "Not now", stay quiet for two weeks. */
export const SNOOZE_MS = 14 * 24 * 60 * 60 * 1000

/** True when Collabo is already running as an installed app, so there is nothing to offer. */
export function isStandaloneDisplay(env: {
  matchesStandalone: boolean
  /** Safari's own flag for a Home Screen app. */
  navigatorStandalone?: boolean | undefined
}): boolean {
  return env.matchesStandalone || env.navigatorStandalone === true
}

/** iPhone, iPad (including the iPadOS "desktop" Safari that reports as a Mac), iPod. */
export function isIosDevice(env: { userAgent: string; platform: string; maxTouchPoints: number }): boolean {
  if (/iPad|iPhone|iPod/.test(env.userAgent)) return true
  return env.platform === 'MacIntel' && env.maxTouchPoints > 1
}

/** Whether a stored "not now" time is still recent enough to stay quiet. */
export function isSnoozed(stored: string | null, now: number): boolean {
  const at = Number(stored)
  return Number.isFinite(at) && at > 0 && now - at < SNOOZE_MS
}

export interface InstallState {
  /** Chrome/Edge/Android: the browser let us show its install dialog from our own button. */
  canPrompt: boolean
  /** iPhone/iPad: no API exists; the person has to use Share -> Add to Home Screen. */
  ios: boolean
  /** Already installed, or running as the installed app. */
  installed: boolean
  /** They said "Not now" recently. */
  snoozed: boolean
}

let deferred: BeforeInstallPromptEvent | null = null
let installed = false
let snoozeStored: string | null = null
let state: InstallState = compute()
const listeners = new Set<() => void>()

function readSnooze(): string | null {
  try {
    return localStorage.getItem(SNOOZE_KEY)
  } catch {
    return null
  }
}

function compute(): InstallState {
  if (typeof window === 'undefined') return { canPrompt: false, ios: false, installed: false, snoozed: false }
  const standalone = isStandaloneDisplay({
    matchesStandalone: window.matchMedia?.('(display-mode: standalone)').matches ?? false,
    navigatorStandalone: (navigator as Navigator & { standalone?: boolean }).standalone,
  })
  return {
    canPrompt: deferred !== null,
    ios: isIosDevice({
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    }),
    installed: installed || standalone,
    snoozed: isSnoozed(snoozeStored, Date.now()),
  }
}

function publish(): void {
  state = compute()
  listeners.forEach((listener) => listener())
}

/** Start listening. Call once, as early as possible: the browser fires the event only once, possibly before the app has drawn. */
export function captureInstallPrompt(): void {
  if (typeof window === 'undefined') return
  snoozeStored = readSnooze()
  state = compute()

  window.addEventListener('beforeinstallprompt', (event) => {
    // Hold it back so Chrome doesn't also show its own mini bar; we offer it ourselves.
    event.preventDefault()
    deferred = event as BeforeInstallPromptEvent
    publish()
  })
  window.addEventListener('appinstalled', () => {
    installed = true
    deferred = null
    publish()
  })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Show the browser's own install dialog (Chrome, Edge, Android). */
async function promptToInstall(): Promise<void> {
  const event = deferred
  if (!event) return
  // The event can be used once, whatever the answer.
  deferred = null
  publish()
  await event.prompt()
  const { outcome } = await event.userChoice
  if (outcome === 'accepted') {
    installed = true
    publish()
  }
}

/** "Not now": stay quiet for two weeks. Remembered on this device only. */
function snooze(): void {
  snoozeStored = String(Date.now())
  try {
    localStorage.setItem(SNOOZE_KEY, snoozeStored)
  } catch {
    // Not remembering is fine: it just asks again next time.
  }
  publish()
}

export function useInstall() {
  const current = useSyncExternalStore(subscribe, () => state, () => state)
  const available = !current.installed && (current.canPrompt || current.ios)
  return {
    ...current,
    /** Something can be offered at all on this browser. */
    available,
    /** Offer it right now (available, and not recently dismissed). */
    shouldOffer: available && !current.snoozed,
    prompt: promptToInstall,
    snooze,
  }
}
