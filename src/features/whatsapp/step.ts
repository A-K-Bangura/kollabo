import type { WhatsappStatusDto } from '@shared/types'

/**
 * The optional "get your reminders on WhatsApp?" step that follows joining a Collabo (choosing a name, joining through a
 * link, or signing in with a personal access code). It is only worth showing when it can actually work, and only once:
 * a person who skips it can still set a number up any time from Team.
 */
export function shouldOfferWhatsappStep(status: WhatsappStatusDto, alreadySeen: boolean): boolean {
  if (alreadySeen) return false
  // Sending is off, in test mode, paused or half set up: a number could not be checked right now, so do not raise it.
  if (!status.available) return false
  // A number already saved (active, or deliberately turned off) is a decision this person has made.
  return status.state === 'none'
}

const KEY = 'collabo:whatsapp-step'
const slot = (projectId: string, memberId: string) => `${projectId}:${memberId}`

function read(): Record<string, true> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, true>) : {}
  } catch {
    return {}
  }
}

/** Has this device already shown this person the step? (Per Collabo and per person, so a shared device asks each of them once.) */
export function hasSeenWhatsappStep(projectId: string, memberId: string): boolean {
  return read()[slot(projectId, memberId)] === true
}

export function markWhatsappStepSeen(projectId: string, memberId: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...read(), [slot(projectId, memberId)]: true }))
  } catch {
    // Storage can be unavailable (private browsing): the step may then show again, which is harmless.
  }
}
