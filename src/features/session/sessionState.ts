import { createContext, useContext } from 'react'

/**
 * What this browser remembers, per Collabo.
 *
 * Choosing a member is attribution, not authentication: it is remembered in localStorage
 * for convenience (one choice for each Collabo this browser has joined, so switching back
 * does not ask again) and is deliberately not a login. The plain access code only ever lives
 * in memory here (from create/regenerate until the page reloads, and only for the Collabo it
 * belongs to); it is never written to storage because the server keeps only a hash.
 */
export interface SessionState {
  /** The member this browser chose to act as in a Collabo, if it has chosen. */
  memberFor: (projectId: string) => string | null
  selectMember: (projectId: string, memberId: string) => void
  forgetMember: (projectId: string) => void
  /** The plain code of ONE Collabo, only between creating/regenerating it and the next reload. */
  revealedCodeFor: (projectId: string) => string | null
  revealCode: (projectId: string, code: string) => void
  clearRevealedCode: () => void
  /** Forget everything about one Collabo on this device (its member choice and any revealed code). */
  forget: (projectId: string) => void
}

export const SessionContext = createContext<SessionState | null>(null)

export function useSessionState(): SessionState {
  const context = useContext(SessionContext)
  if (!context) throw new Error('useSessionState must be used inside <SessionProvider>')
  return context
}
