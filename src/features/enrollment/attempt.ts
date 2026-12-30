/**
 * One sign-up through a public link, remembered on this device while it is in flight.
 *
 * A sign-up has an id and a secret the browser makes up. The server uses them so that retrying an interrupted request
 * (a bad connection, a reload) returns the same person instead of creating a second one, and so that only this browser
 * can ask for its personal access code again within a few minutes. The secret never leaves this device except in the
 * sign-up request itself. A personal access code is NEVER stored here, only what is needed to ask for it again.
 */
export interface StoredAttempt {
  attemptId: string
  attemptSecret: string
  /** What was typed, so a reload can finish the sign-up without asking again. */
  name: string
  /** Set just before the request goes out: from then on the server may already have made the member. */
  sent: boolean
}

const KEY = 'collabo:join'

/** The public half of the link names the sign-up, so two links on one device never mix. */
const slot = (token: string) => token.split('.')[0] ?? token

function readAll(): Record<string, StoredAttempt> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, StoredAttempt>) : {}
  } catch {
    return {}
  }
}

function writeAll(all: Record<string, StoredAttempt>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(all))
  } catch {
    // Storage can be unavailable (private browsing). A sign-up still works; it just cannot be resumed after a reload.
  }
}

function randomSecret(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

export function readAttempt(token: string): StoredAttempt | null {
  const found = readAll()[slot(token)]
  return found && typeof found.attemptId === 'string' && typeof found.attemptSecret === 'string' ? found : null
}

export function startAttempt(token: string, name: string): StoredAttempt {
  const attempt: StoredAttempt = { attemptId: crypto.randomUUID(), attemptSecret: randomSecret(), name, sent: false }
  writeAll({ ...readAll(), [slot(token)]: attempt })
  return attempt
}

export function saveAttempt(token: string, attempt: StoredAttempt): void {
  writeAll({ ...readAll(), [slot(token)]: attempt })
}

export function clearAttempt(token: string): void {
  const all = readAll()
  delete all[slot(token)]
  writeAll(all)
}
