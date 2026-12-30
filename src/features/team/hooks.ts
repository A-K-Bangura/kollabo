import type { MemberDto } from '@shared/types'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { toast } from 'sonner'
import { useProjectKeys, useProjectScope } from '@/features/scope/useScope'
import { useReportError } from '@/features/session/hooks'
import { useSessionState } from '@/features/session/sessionState'
import { api, ApiClientError, type DeactivateInput } from '@/lib/api'

export function useMembersQuery() {
  const scope = useProjectScope()
  const keys = useProjectKeys()
  return useQuery({ queryKey: keys.members, queryFn: scope.api.listMembers })
}

/** Name lookups that still work for removed members, so old tasks keep their names. */
export function useMemberLookup() {
  const { data } = useMembersQuery()
  return useMemo(() => {
    const members = data ?? []
    const byId = new Map(members.map((member) => [member.id, member]))
    return {
      members,
      activeMembers: members.filter((member) => member.isActive),
      find: (id: string | null): MemberDto | undefined => (id ? byId.get(id) : undefined),
    }
  }, [data])
}

/** Keeps the cached list in the order the API returns it: oldest first, by creation time. */
function mergeMembers(existing: MemberDto[] | undefined, incoming: MemberDto[]): MemberDto[] {
  const ids = new Set(incoming.map((member) => member.id))
  return [...(existing ?? []).filter((member) => !ids.has(member.id)), ...incoming]
}

function replaceMember(members: MemberDto[] | undefined, member: MemberDto): MemberDto[] | undefined {
  return members?.map((existing) => (existing.id === member.id ? member : existing))
}

/**
 * Where adding people is restricted (a Managed Collabo, or one with sign-up controls) the first attempt is refused and
 * says what it needs. Turn that into words a person can act on.
 */
export function friendlyAddError(error: unknown): Error {
  if (error instanceof ApiClientError && error.code === 'OWNER_REQUIRED') {
    return new Error('Only the owner can add people to this Collabo. Ask them, or use the sign-up link if there is one.')
  }
  if (error instanceof ApiClientError && error.code === 'MANAGER_REQUIRED') {
    return new Error('Only the organiser can add people to this Collabo.')
  }
  return error instanceof Error ? error : new Error('Something went wrong. Please try again.')
}

/** Adds one person by hand. A name that is already taken is an error the form shows. */
export function useAddMember() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const report = useReportError()
  return useMutation({
    mutationFn: async (input: string | { name: string; proof?: string }) => {
      const { name, proof } = typeof input === 'string' ? { name: input, proof: undefined } : input
      const result = await scope.api.addMembers([name], proof).catch((error: unknown) => {
        throw friendlyAddError(error)
      })
      if (!result.member) throw new Error('The person was not added.')
      return { member: result.member, credentials: result.credentials ?? [] }
    },
    onSuccess: ({ member }) => {
      queryClient.setQueryData<MemberDto[]>(keys.members, (members) => mergeMembers(members, [{ ...member, hasAccessCode: true }]))
    },
    onError: (error) => {
      // Needing the PIN is not a failure: the screen asks for it and tries again.
      if (!(error instanceof ApiClientError && error.code === 'OWNER_PROOF_REQUIRED')) report(error)
    },
  })
}

/** Adds many people from a pasted list. Names already in the Collabo are skipped and reported back. */
export function useAddMembers() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const report = useReportError()
  return useMutation({
    mutationFn: ({ names, proof }: { names: string[]; proof?: string }) =>
      scope.api.addMembers(names, proof).catch((error: unknown) => {
        throw friendlyAddError(error)
      }),
    onSuccess: (result) => {
      queryClient.setQueryData<MemberDto[]>(keys.members, (members) =>
        mergeMembers(members, result.members),
      )
    },
    onError: (error) => {
      if (!(error instanceof ApiClientError && error.code === 'OWNER_PROOF_REQUIRED')) report(error)
    },
  })
}

export function useRenameMember() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  return useMutation({
    mutationFn: ({ member, name }: { member: MemberDto; name: string }) =>
      scope.api.renameMember(member.id, name),
    onSuccess: (renamed) => {
      queryClient.setQueryData<MemberDto[]>(keys.members, (members) => replaceMember(members, renamed))
      // Names are shown on tasks and history too.
      void queryClient.invalidateQueries({ queryKey: keys.tasks })
      void queryClient.invalidateQueries({ queryKey: keys.taskPrefix })
    },
  })
}

/**
 * Removes someone from the team. If they still have unfinished work the server refuses
 * (MEMBER_HAS_OPEN_TASKS) until a decision is made; the dialog that calls this handles that.
 */
export function useDeactivateMember() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  return useMutation({
    mutationFn: ({ member, ...input }: { member: MemberDto } & DeactivateInput) =>
      scope.api.deactivateMember(member.id, input),
    onSuccess: (_result, { member }) => {
      queryClient.setQueryData<MemberDto[]>(keys.members, (members) =>
        members?.map((existing) => (existing.id === member.id ? { ...existing, isActive: false } : existing)),
      )
      // Their open tasks may have been handed over or shed an assignee.
      void queryClient.invalidateQueries({ queryKey: keys.tasks })
      void queryClient.invalidateQueries({ queryKey: keys.taskPrefix })
      toast.success(`${member.name} was removed`)
    },
  })
}

export function useReactivateMember() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const report = useReportError()
  return useMutation({
    mutationFn: ({ member, proof }: { member: MemberDto; proof?: string }) => scope.api.reactivateMember(member.id, proof),
    onSuccess: ({ member }) => {
      queryClient.setQueryData<MemberDto[]>(keys.members, (members) => replaceMember(members, member))
      toast.success(`${member.name} is back on the team`)
    },
    onError: (error) => {
      if (!(error instanceof ApiClientError && error.code === 'OWNER_PROOF_REQUIRED')) report(error)
    },
  })
}

/**
 * New code, old code dead, every other session signed out. This browser keeps
 * its own (re-issued) session, and gets to see and copy the new code once.
 */
export function useRegenerateCode() {
  const { revealCode } = useSessionState()
  const { projectId } = useProjectScope()
  const report = useReportError()
  return useMutation({
    mutationFn: api.regenerateCode,
    onSuccess: (code) => {
      revealCode(projectId, code)
      toast.success('New code generated. The old one no longer works.')
    },
    onError: report,
  })
}

/** Managed only: a new personal access code for someone who lost theirs. Their old code and sessions end at once. */
export function useResetCredential() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  return useMutation({
    mutationFn: ({ member, proof, reason }: { member: MemberDto; proof?: string; reason?: string }) =>
      scope.api.resetCredential(member.id, { ...(proof ? { proof } : {}), ...(reason ? { reason } : {}) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: keys.members })
    },
  })
}
