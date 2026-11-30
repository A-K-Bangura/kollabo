import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { MEMBER_SCOPE_ROOT } from '@/features/scope/useScope'
import { useReportError } from '@/features/session/hooks'
import { useSessionState } from '@/features/session/sessionState'
import { api } from '@/lib/api'
import { queryKeys } from '@/lib/queryKeys'

/**
 * The Collabos this browser has joined. Always asked for fresh when a screen needs it (it is
 * a few names, and it is how the list notices a Collabo whose code changed), but never
 * on a timer: like everything in Collabo, it only updates when the person looks.
 */
export function useCollabosQuery(enabled = true) {
  return useQuery({
    queryKey: queryKeys.collabos,
    queryFn: api.listCollabos,
    enabled,
    staleTime: 0,
    retry: false,
  })
}

/**
 * Open another Collabo with a tap. Everything the Collabos' screens fetched is dropped, so
 * the one being entered starts from a fresh look (as when opening the app) and nothing of
 * the one being left can show in it; every key already carries its Collabo's id as well,
 * so the two could never be confused even if a stale copy lingered. The shared "which
 * Collabo am I in" answer is updated in place rather than cleared, because screens that are
 * still mounted (the app shell, the paused notice) are watching it.
 */
export function useSwitchCollabo() {
  const queryClient = useQueryClient()
  const { clearRevealedCode } = useSessionState()
  const navigate = useNavigate()
  const report = useReportError()

  return useMutation({
    mutationFn: (projectId: string) => api.switchCollabo(projectId),
    onSuccess: (project) => {
      queryClient.removeQueries({ queryKey: MEMBER_SCOPE_ROOT })
      clearRevealedCode()
      queryClient.setQueryData(queryKeys.project, project)
      void queryClient.invalidateQueries({ queryKey: queryKeys.collabos })
      toast.success(`Switched to ${project.name}`)
      // The Collabo itself decides what comes next: the app, "who are you?", or the paused notice.
      void navigate('/today', { replace: true })
    },
    // A Collabo whose code changed since: the session-lost handler explains it and goes to the front door.
    onError: report,
  })
}

/** Forget one Collabo on this device. Its code still works to join again. */
export function useForgetCollabo() {
  const queryClient = useQueryClient()
  const { forget } = useSessionState()
  const navigate = useNavigate()
  const report = useReportError()

  return useMutation({
    mutationFn: ({ projectId }: { projectId: string; name: string; wasOpen: boolean }) =>
      api.forgetCollabo(projectId),
    onSuccess: (_result, { projectId, name, wasOpen }) => {
      forget(projectId)
      toast.success(`${name} was removed from this device`)
      if (wasOpen) {
        queryClient.clear()
        void navigate('/', { replace: true })
      } else {
        void queryClient.invalidateQueries({ queryKey: queryKeys.collabos })
      }
    },
    onError: report,
  })
}
