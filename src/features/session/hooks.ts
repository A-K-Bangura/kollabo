import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { memberPrefix, projectKeysFor, useOptionalProjectScope } from '@/features/scope/useScope'
import { api, ApiClientError, isSessionError } from '@/lib/api'
import { queryKeys } from '@/lib/queryKeys'
import { useSessionState } from './sessionState'

export function useProjectQuery() {
  return useQuery({
    queryKey: queryKeys.project,
    queryFn: api.getProject,
    // A 401 here just means "not signed in": do not retry or treat it as a failure.
    retry: false,
  })
}

/** Turns any failure into feedback. Lost sessions are handled globally, not here. */
export function useReportError() {
  const { forgetMember } = useSessionState()
  const projectId = useOptionalProjectScope()?.projectId
  const navigate = useNavigate()

  return useCallback(
    (error: unknown) => {
      if (isSessionError(error)) return
      if (error instanceof ApiClientError && error.code === 'MEMBER_REQUIRED') {
        if (projectId) forgetMember(projectId)
        toast.error(error.message)
        void navigate('/who', { replace: true })
        return
      }
      toast.error(error instanceof Error ? error.message : 'Something went wrong. Please try again.')
    },
    [forgetMember, navigate, projectId],
  )
}

/** Exchange an access code for a session, replacing whatever Collabo was open. */
export function useEnterCode() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: api.enterCode,
    onSuccess: (project) => {
      // Never let one Collabo's cached data bleed into the next.
      queryClient.clear()
      queryClient.setQueryData(queryKeys.project, project)
    },
  })
}

/**
 * Leave the Collabo this browser is in: it is removed from this device and the person
 * returns to the front door, where any other Collabos they have joined are one tap away.
 * Pass the Collabo's id (when known) so the name remembered for it is forgotten too.
 */
export function useLeaveCollabo() {
  const queryClient = useQueryClient()
  const { forget } = useSessionState()
  const navigate = useNavigate()
  const report = useReportError()

  return useMutation({
    mutationFn: (_projectId?: string) => api.leaveCollabo(),
    onSuccess: (_result, projectId) => {
      queryClient.clear()
      if (projectId) forget(projectId)
      void navigate('/', { replace: true })
    },
    onError: report,
  })
}

/** Create a Collabo. The creator is signed in and is the acting member straight away. */
export function useCreateProject() {
  const queryClient = useQueryClient()
  const { selectMember, revealCode } = useSessionState()

  return useMutation({
    mutationFn: api.createProject,
    onSuccess: ({ project, members, creatorMemberId, accessCode }) => {
      queryClient.clear()
      queryClient.setQueryData(queryKeys.project, project)
      // A Managed Collabo gave everyone listed a personal code just now; show that to the organiser straight away.
      queryClient.setQueryData(
        projectKeysFor(memberPrefix(project.id)).members,
        project.mode === 'managed' ? members.map((member) => ({ ...member, hasAccessCode: true })) : members,
      )
      selectMember(project.id, creatorMemberId)
      // The one moment the plain code exists. It is held in memory only, for this Collabo only.
      // (A Managed Collabo has no shared code: its people each get their own, shown on the next screen.)
      if (accessCode !== null) revealCode(project.id, accessCode)
    },
  })
}
