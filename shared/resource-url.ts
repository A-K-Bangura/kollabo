import { LIMITS } from './constants.js'

/**
 * Project resources are links to things that live elsewhere. Collabo only stores the address and
 * never fetches it, so the checks here are about what is safe to STORE and to put in an `href`:
 * an absolute http(s) address with a real host and nothing hidden in it.
 */

export type ResourceUrlResult =
  | { ok: true; href: string; host: string }
  | { ok: false; message: string }

export const RESOURCE_URL_HELP = 'Enter a full web address that starts with https:// (or http://).'

// The URL parser silently drops tabs and line breaks and trims spaces, which would let a
// malformed value look valid. Any whitespace or control character is refused outright.
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001F\u007F-\u009F]/

/** Only an explicit `http://` or `https://` is accepted (so `http:/x`, `https:x` and `//x` are not). */
const HTTP_PREFIX = /^https?:\/\//i

/**
 * Validates what someone typed and returns the address to store: the browser's own normalised
 * form, so what is saved is exactly what a link will open. Never throws.
 */
export function parseResourceUrl(input: string): ResourceUrlResult {
  const text = input.trim()
  if (text === '') return { ok: false, message: 'A web address is required' }
  if (text.length > LIMITS.resourceUrl) {
    return { ok: false, message: `The web address must be ${LIMITS.resourceUrl} characters or fewer` }
  }
  if (WHITESPACE_OR_CONTROL.test(text) || !HTTP_PREFIX.test(text)) {
    return { ok: false, message: RESOURCE_URL_HELP }
  }
  // The URL parser "repairs" `https:///x` into `https://x/`. A host that had to be repaired is a typo, not a link.
  if (/^https?:\/\/[/\\]/i.test(text)) return { ok: false, message: RESOURCE_URL_HELP }

  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, message: RESOURCE_URL_HELP }
  }

  // Belt and braces: `new URL` already lower-cases the scheme, and anything else (javascript:, data:, file:...)
  // was refused by the prefix check above.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, message: RESOURCE_URL_HELP }
  // No host, or one with an empty part (`.example.com`, `example..com`), cannot be a real website.
  if (url.hostname === '' || /(^\.|\.\.)/.test(url.hostname)) return { ok: false, message: RESOURCE_URL_HELP }
  // https://trusted.com@evil.com/ looks like one site and opens another; a password in a link is a leak. Neither belongs here.
  if (url.username !== '' || url.password !== '') {
    return { ok: false, message: 'Leave out any username or password: the address should be the plain link.' }
  }
  if (url.href.length > LIMITS.resourceUrl) {
    return { ok: false, message: `The web address must be ${LIMITS.resourceUrl} characters or fewer` }
  }
  return { ok: true, href: url.href, host: displayHost(url.hostname) }
}

/** "www.example.com" shown as "example.com". Purely for display. */
function displayHost(hostname: string): string {
  return hostname.replace(/^www\./i, '').toLowerCase()
}

/**
 * The address to put in an `href`, or null when the stored value is not a safe web address. The server
 * only ever stores validated addresses; this is the second check, at the moment of rendering.
 */
export function safeHref(stored: string): string | null {
  const parsed = parseResourceUrl(stored)
  return parsed.ok ? parsed.href : null
}

/** The website part of a stored address, for showing next to a resource (never the path or query). */
export function resourceHost(stored: string): string {
  const parsed = parseResourceUrl(stored)
  return parsed.ok ? parsed.host : ''
}

export type ResourceKind = 'website' | 'document' | 'folder' | 'community' | 'video' | 'code' | 'form'

/**
 * A guess at what a link is, from its address alone, so the list can show a recognisable icon.
 * Nothing is fetched: this reads the text of the URL and nothing else.
 */
export function resourceKind(stored: string): ResourceKind {
  let url: URL
  try {
    url = new URL(stored)
  } catch {
    return 'website'
  }
  const host = displayHost(url.hostname)
  const path = url.pathname.toLowerCase()
  const is = (domain: string) => host === domain || host.endsWith(`.${domain}`)

  if (host === 'chat.whatsapp.com' || host === 'wa.me' || host === 'whatsapp.com' || is('t.me') || host === 'discord.gg' || is('discord.com') || is('slack.com') || is('telegram.me')) {
    return 'community'
  }
  if (host === 'docs.google.com' && path.startsWith('/forms')) return 'form'
  if (host === 'forms.gle' || is('typeform.com') || is('tally.so') || is('jotform.com') || is('forms.office.com')) return 'form'
  if (host === 'drive.google.com' && path.includes('/folders')) return 'folder'
  if (is('dropbox.com') && path.startsWith('/scl/fo')) return 'folder'
  if (host === 'docs.google.com' || is('notion.so') || is('notion.site') || is('coda.io') || is('dropbox.com') || host === 'drive.google.com' || /\.(pdf|docx?|xlsx?|pptx?|txt)$/.test(path)) {
    return 'document'
  }
  if (is('youtube.com') || host === 'youtu.be' || is('vimeo.com') || is('loom.com')) return 'video'
  if (is('github.com') || is('gitlab.com') || is('bitbucket.org') || is('codepen.io') || is('stackblitz.com') || is('codesandbox.io')) return 'code'
  return 'website'
}
