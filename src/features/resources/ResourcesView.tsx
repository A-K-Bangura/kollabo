import { resourceHost, resourceKind, safeHref } from '@shared/resource-url'
import type { ResourceDto } from '@shared/types'
import { ExternalLink, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Button, IconButton } from '@/components/ui/Button'
import { buttonStyles } from '@/components/ui/buttonStyles'
import { ConfirmDialog } from '@/components/ui/Dialog'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/feedback'
import { ReasonPrompt } from '@/features/admin/ReasonPrompt'
import { useIsAdminViewer } from '@/features/scope/useScope'
import { useCanManage } from '@/features/session/context'
import { formatRefreshed, relativeTime } from '@/lib/dates'
import { useNow } from '@/lib/useNow'
import { ResourceFormDialog } from './ResourceFormDialog'
import { ResourceIcon } from './ResourceIcon'
import { kindLabel } from './kinds'
import { useDeleteResource, useResourcesQuery } from './hooks'

function ResourceCard({
  resource,
  readOnly,
  onEdit,
  onDelete,
}: {
  resource: ResourceDto
  readOnly: boolean
  onEdit: () => void
  onDelete: () => void
}) {
  const href = safeHref(resource.url)
  const kind = resourceKind(resource.url)
  const host = resourceHost(resource.url)
  const edited = resource.version > 1

  return (
    <li className="rounded-2xl border border-line bg-surface p-4">
      <div className="flex items-start gap-3">
        <ResourceIcon kind={kind} />
        <div className="min-w-0 flex-1">
          {/* Text only: React escapes titles and descriptions, so nothing typed here can become markup. */}
          <h3 className="text-[15px] font-semibold leading-snug [overflow-wrap:anywhere]">{resource.title}</h3>
          <p className="mt-0.5 text-sm text-muted [overflow-wrap:anywhere]">
            {kindLabel(kind)}
            {host && ` · ${host}`}
          </p>
          {resource.description && (
            <p className="mt-2 whitespace-pre-line text-[15px] [overflow-wrap:anywhere]">{resource.description}</p>
          )}
          <p className="mt-2 text-xs text-muted">
            Added by {resource.createdBy.name} · {relativeTime(resource.createdAt)}
            {edited && ` · edited by ${resource.updatedBy.name} ${relativeTime(resource.updatedAt)}`}
          </p>
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2">
        {href ? (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonStyles('secondary', 'sm', 'min-w-0')}
          >
            <ExternalLink className="size-4" aria-hidden />
            Open
            <span className="sr-only"> {resource.title} (opens in a new tab)</span>
          </a>
        ) : (
          <span className="text-sm text-muted">This link can’t be opened.</span>
        )}
        {!readOnly && (
          <div className="ml-auto flex items-center gap-1">
            <IconButton label={`Edit ${resource.title}`} onClick={onEdit}>
              <Pencil className="size-4" aria-hidden />
            </IconButton>
            <IconButton label={`Remove ${resource.title}`} onClick={onDelete} className="text-danger hover:text-danger">
              <Trash2 className="size-4" aria-hidden />
            </IconButton>
          </div>
        )}
      </div>
    </li>
  )
}

/**
 * A Collabo's shared links. Used twice, like the task and team screens: by project members, and by
 * administrators looking at any Collabo (an administrator removing something is asked why).
 */
export function ResourcesView({ readOnly: forcedReadOnly = false }: { readOnly?: boolean }) {
  const admin = useIsAdminViewer()
  // In a Managed Collabo only the organiser keeps the list; everyone else just reads and opens it.
  const canManage = useCanManage()
  const readOnly = forcedReadOnly || !canManage
  const query = useResourcesQuery()
  const remove = useDeleteResource()
  const now = useNow()
  // One form for adding and editing. It is rebuilt each time it opens (the key changes), so it always starts
  // from the right values, and it is only closed (never removed) otherwise, so focus returns to the button.
  const [form, setForm] = useState<{ key: number; resource: ResourceDto | null; open: boolean }>({ key: 0, resource: null, open: false })
  const openForm = (resource: ResourceDto | null) => setForm((previous) => ({ key: previous.key + 1, resource, open: true }))
  const [removing, setRemoving] = useState<ResourceDto | null>(null)

  const addButton = !readOnly && (
    <Button onClick={() => openForm(null)}>
      <Plus className="size-4" aria-hidden />
      Add resource
    </Button>
  )

  return (
    <>
      <div className="mb-4 flex flex-col gap-3">
        <p className="text-sm text-muted">
          Links your team keeps handy. Collabo only saves the link; whoever opens it needs access from the website that hosts it.
        </p>
        {addButton && <div className="flex">{addButton}</div>}
        <div className="flex items-center justify-between gap-3">
          <p aria-live="polite" className="min-w-0 truncate text-sm text-muted">
            {query.dataUpdatedAt > 0 && `Last refreshed ${formatRefreshed(query.dataUpdatedAt, now)}`}
          </p>
          <Button variant="secondary" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <RefreshCw className={query.isFetching ? 'size-4 animate-spin' : 'size-4'} aria-hidden />
            Refresh
          </Button>
        </div>
      </div>

      {query.isPending ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading resources">
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
        </div>
      ) : query.isError ? (
        <ErrorState message={query.error.message} onRetry={() => void query.refetch()} />
      ) : query.data.length === 0 ? (
        <EmptyState
          title="No resources yet."
          description="Add the links your team keeps going back to: a handbook, a shared folder, the group chat."
          action={addButton || undefined}
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {query.data.map((resource) => (
            <ResourceCard
              key={resource.id}
              resource={resource}
              readOnly={readOnly}
              onEdit={() => openForm(resource)}
              onDelete={() => setRemoving(resource)}
            />
          ))}
        </ul>
      )}

      <ResourceFormDialog
        key={form.key}
        open={form.open}
        resource={form.resource}
        onClose={() => setForm((previous) => ({ ...previous, open: false }))}
      />

      {admin ? (
        <ReasonPrompt
          open={removing !== null}
          onClose={() => setRemoving(null)}
          title={`Remove “${removing?.title ?? ''}”?`}
          description="Only the link is removed from this Collabo. Nothing at the other end is touched."
          confirmLabel="Remove"
          danger
          onConfirm={async (reason) => {
            if (removing) await remove.mutateAsync({ resource: removing, reason })
          }}
        />
      ) : (
        <ConfirmDialog
          open={removing !== null}
          onClose={() => setRemoving(null)}
          title={`Remove “${removing?.title ?? ''}”?`}
          description="Only the link is removed from this Collabo. The document or website itself is not touched."
          confirmLabel="Remove"
          loading={remove.isPending}
          onConfirm={() => {
            if (removing) remove.mutate({ resource: removing }, { onSettled: () => setRemoving(null) })
          }}
        />
      )}
    </>
  )
}
