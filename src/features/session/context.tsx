import { createContext, useContext } from 'react'
import { useOptionalProjectScope } from '@/features/scope/useScope'
import type { MemberDto, ProjectDto } from '@shared/types'
import { useMembersQuery } from '@/features/team/hooks'
import { useSessionState } from './sessionState'

export const ProjectContext = createContext<ProjectDto | null>(null)

/** The Collabo this browser is inside. Only usable below <ProjectGate>. */
export function useCurrentProject(): ProjectDto {
  const project = useContext(ProjectContext)
  if (!project) throw new Error('useCurrentProject must be used below <ProjectGate>')
  return project
}

export const MemberContext = createContext<MemberDto | null>(null)

/**
 * The acting member. In a Collaborative Collabo that is whoever this browser chose (attribution, not a login). In a
 * Managed one it is whoever the SERVER says the session is: there is nothing to choose, and nothing stored here can
 * change it.
 */
export function useActingMember(): MemberDto | null {
  const project = useCurrentProject()
  const { memberFor } = useSessionState()
  const members = useMembersQuery()

  const chosen = project.mode === 'managed' ? project.viewer.memberId : memberFor(project.id)
  if (!chosen) return null
  return members.data?.find((member) => member.id === chosen && member.isActive) ?? null
}

/**
 * May this person create and change tasks, resources and people? Always true in a Collaborative Collabo and for an
 * administrator; in a Managed one only the organiser. This only decides what to OFFER: the server refuses the same
 * requests from anyone else whatever the screen shows.
 */
export function useCanManage(): boolean {
  const scope = useOptionalProjectScope()
  const project = useContext(ProjectContext)
  if (scope?.viewer === 'admin') return true
  return project?.viewer.canManage ?? true
}

/** True inside a Managed Collabo (never for an administrator's view of one: they are not a participant). */
export function useIsManaged(): boolean {
  const scope = useOptionalProjectScope()
  const project = useContext(ProjectContext)
  return scope?.viewer !== 'admin' && project?.mode === 'managed'
}

/**
 * The acting member. Only usable below <MemberGate>, which resolves the member
 * once and passes it down, so screens can never observe a half-cleared cache.
 */
export function useCurrentMember(): MemberDto {
  const member = useContext(MemberContext)
  if (!member) throw new Error('useCurrentMember must be used below <MemberGate>')
  return member
}
