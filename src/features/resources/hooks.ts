import type { CreateResourceInput, UpdateResourceInput } from '@shared/schemas'
import type { ResourceDto } from '@shared/types'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useProjectKeys, useProjectScope } from '@/features/scope/useScope'
import { useReportError } from '@/features/session/hooks'
import { ApiClientError } from '@/lib/api'

export function useResourcesQuery() {
  const scope = useProjectScope()
  const keys = useProjectKeys()
  return useQuery({ queryKey: keys.resources, queryFn: scope.api.listResources })
}

/** Someone else changed or removed it first: what is on screen is stale, so bring it up to date. */
function isStale(error: unknown): boolean {
  return error instanceof ApiClientError && (error.code === 'RESOURCE_CONFLICT' || error.code === 'RESOURCE_NOT_FOUND')
}

/**
 * Adding a link. The form shows a failure itself (next to the field it is about), so this does not
 * also pop up a message.
 */
export function useCreateResource() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  return useMutation({
    mutationFn: (input: CreateResourceInput) => scope.api.createResource(input),
    onSuccess: (resource) => {
      queryClient.setQueryData<ResourceDto[]>(keys.resources, (existing) => [
        resource,
        ...(existing ?? []).filter((item) => item.id !== resource.id),
      ])
    },
  })
}

export function useUpdateResource() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  return useMutation({
    mutationFn: ({ resource, input }: { resource: ResourceDto; input: Omit<UpdateResourceInput, 'expectedVersion'> }) =>
      scope.api.updateResource(resource.id, { ...input, expectedVersion: resource.version }),
    onSuccess: (updated) => {
      queryClient.setQueryData<ResourceDto[]>(keys.resources, (existing) =>
        existing?.map((item) => (item.id === updated.id ? updated : item)),
      )
    },
    onError: (error) => {
      if (isStale(error)) void queryClient.invalidateQueries({ queryKey: keys.resources })
    },
  })
}

export function useDeleteResource() {
  const queryClient = useQueryClient()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const report = useReportError()
  return useMutation({
    mutationFn: ({ resource, reason }: { resource: ResourceDto; reason?: string }) =>
      scope.api.deleteResource(resource.id, reason),
    onSuccess: (_result, { resource }) => {
      queryClient.setQueryData<ResourceDto[]>(keys.resources, (existing) =>
        existing?.filter((item) => item.id !== resource.id),
      )
    },
    onError: (error) => {
      // Already gone (someone else removed it): the list is simply out of date.
      if (isStale(error)) void queryClient.invalidateQueries({ queryKey: keys.resources })
      report(error)
    },
  })
}
