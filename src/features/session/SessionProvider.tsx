import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { SessionContext, type SessionState } from './sessionState'

const STORAGE_KEY = 'collabo:members'
/** The single-Collabo format used before a browser could hold several. */
const LEGACY_KEY = 'collabo:member'

type Choices = Record<string, string>

function readChoices(): Choices {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    const choices: Choices = {}
    if (typeof parsed === 'object' && parsed !== null) {
      for (const [projectId, memberId] of Object.entries(parsed)) {
        if (typeof memberId === 'string') choices[projectId] = memberId
      }
    }

    // Carry over what the previous version remembered, then drop it.
    const legacy: unknown = JSON.parse(localStorage.getItem(LEGACY_KEY) ?? 'null')
    if (
      typeof legacy === 'object' &&
      legacy !== null &&
      typeof (legacy as { projectId?: unknown }).projectId === 'string' &&
      typeof (legacy as { memberId?: unknown }).memberId === 'string'
    ) {
      const { projectId, memberId } = legacy as { projectId: string; memberId: string }
      choices[projectId] ??= memberId
      writeChoices(choices)
    }
    localStorage.removeItem(LEGACY_KEY)
    return choices
  } catch {
    // Storage can be unavailable or corrupted; behave as if nothing was remembered.
    return {}
  }
}

function writeChoices(choices: Choices): void {
  try {
    if (Object.keys(choices).length > 0) localStorage.setItem(STORAGE_KEY, JSON.stringify(choices))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Not remembering is fine: the person just picks their name again next time.
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [choices, setChoices] = useState<Choices>(readChoices)
  const [revealed, setRevealed] = useState<{ projectId: string; code: string } | null>(null)

  const update = useCallback((change: (current: Choices) => Choices) => {
    setChoices((current) => {
      const next = change(current)
      writeChoices(next)
      return next
    })
  }, [])

  const selectMember = useCallback(
    (projectId: string, memberId: string) => update((current) => ({ ...current, [projectId]: memberId })),
    [update],
  )

  const forgetMember = useCallback(
    (projectId: string) =>
      update((current) => {
        const { [projectId]: _dropped, ...rest } = current
        return rest
      }),
    [update],
  )

  const forget = useCallback(
    (projectId: string) => {
      forgetMember(projectId)
      setRevealed((current) => (current?.projectId === projectId ? null : current))
    },
    [forgetMember],
  )

  const value = useMemo<SessionState>(
    () => ({
      memberFor: (projectId) => choices[projectId] ?? null,
      selectMember,
      forgetMember,
      revealedCodeFor: (projectId) => (revealed?.projectId === projectId ? revealed.code : null),
      revealCode: (projectId, code) => setRevealed({ projectId, code }),
      clearRevealedCode: () => setRevealed(null),
      forget,
    }),
    [choices, revealed, selectMember, forgetMember, forget],
  )

  return <SessionContext value={value}>{children}</SessionContext>
}
