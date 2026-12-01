import type { AdminOwnershipQueueItemDto } from '@shared/types'
import { useQuery } from '@tanstack/react-query'
import { format, parseISO } from 'date-fns'
import { Link } from 'react-router'
import { PageHeader } from '@/components/layout/PageHeader'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/feedback'
import { adminApi } from '@/lib/adminApi'
import { adminKeys } from './hooks'
import { AdminRefresh } from './ui'

function Row({ item }: { item: AdminOwnershipQueueItemDto }) {
  return (
    <li>
      <Link to={`/admin/projects/${item.projectId}`} className="flex flex-col gap-0.5 px-4 py-3 hover:bg-raised">
        <span className="flex items-center gap-2 text-[15px] font-medium">
          {item.projectName}
          <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${item.ownershipState === 'unresolved' ? 'bg-warn-soft text-warn' : 'bg-raised text-ink'}`}>
            {item.ownershipState === 'unresolved' ? 'Owner not confirmed' : 'Awaiting PIN setup'}
          </span>
          {item.hasPendingSetup && <span className="text-xs text-muted">setup code issued</span>}
        </span>
        <span className="text-sm text-muted">
          {item.activeMembers} {item.activeMembers === 1 ? 'person' : 'people'} · created {format(parseISO(item.createdAt), 'MMM d, yyyy')}
          {item.ownerName ? ` · owner: ${item.ownerName}` : item.earliestMember ? ` · earliest member (a hint, not proof): ${item.earliestMember}` : ''}
          {item.projectStatus !== 'active' ? ` · ${item.projectStatus}` : ''}
        </span>
      </Link>
    </li>
  )
}

/**
 * Collabos from before owners existed. V2 recorded no creator, so only a Collabo with a single
 * member was given an owner automatically; every other one waits here for an administrator to name
 * the owner. Both kinds keep working, but their owner-only actions stay blocked until resolved.
 */
export function OwnershipQueuePage() {
  const query = useQuery({ queryKey: adminKeys.ownershipQueue, queryFn: () => adminApi.ownershipQueue({ limit: 100 }) })
  return (
    <>
      <PageHeader title="Ownership" subtitle="Collabos waiting for an owner to be confirmed or set up.">
        <AdminRefresh onRefresh={() => query.refetch()} refreshing={query.isFetching} updatedAt={query.dataUpdatedAt} />
      </PageHeader>
      {query.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : query.isError ? (
        <ErrorState message="Couldn’t load the queue." onRetry={() => void query.refetch()} />
      ) : query.data.items.length === 0 ? (
        <EmptyState title="Nothing to resolve" description="Every live Collabo has an owner who has set a PIN." />
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
          {query.data.items.map((item) => (
            <Row key={item.projectId} item={item} />
          ))}
        </ul>
      )}
    </>
  )
}
