import type { EnrollmentDto } from '@shared/types'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { ErrorState, Skeleton } from '@/components/ui/feedback'
import { adminApi } from '@/lib/adminApi'
import { cn } from '@/lib/cn'
import { adminKeys } from './hooks'
import { ReasonPrompt } from './ReasonPrompt'
import { SectionHeading } from './ui'

const STATUS: Record<EnrollmentDto['status'], { label: string; tone: string }> = {
  open: { label: 'Open', tone: 'bg-success-soft text-success' },
  closed: { label: 'Closed', tone: 'bg-raised text-muted' },
  full: { label: 'Full', tone: 'bg-warn-soft text-warn' },
  disabled: { label: 'Off', tone: 'bg-raised text-muted' },
}

type Action = 'close' | 'disable' | 'rotate'

const COPY: Record<Action, { title: string; description: string; confirm: string }> = {
  close: { title: 'Close sign-up?', description: 'The link shows “sign-up is closed”. People already in are not affected. Only the owner can open it again.', confirm: 'Close sign-up' },
  rotate: { title: 'Replace the link?', description: 'The current link stops working at once. Only the owner can see the new one, so tell them.', confirm: 'Replace link' },
  disable: { title: 'Switch sign-up off?', description: 'The link stops working. The owner can turn it on again, which makes a new link.', confirm: 'Switch off' },
}

/**
 * What an administrator can do about a Collabo's public sign-up: look, and switch it OFF. Never on, and never the link
 * itself: opening a Collabo to strangers is the owner's decision. Nobody already in is ever signed out by this.
 */
export function AdminEnrollmentPanel({ projectId, deleted }: { projectId: string; deleted: boolean }) {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: adminKeys.enrollment(projectId), queryFn: () => adminApi.enrollment(projectId) })
  const [action, setAction] = useState<Action | null>(null)

  if (query.isPending) return <Skeleton className="h-24 w-full" />
  if (query.isError) return <ErrorState message="Couldn’t load sign-up settings." onRetry={() => void query.refetch()} />
  const enrollment = query.data
  if (!enrollment.configured) {
    return (
      <section aria-labelledby="enrollment-admin-heading">
        <SectionHeading id="enrollment-admin-heading">Public sign-up</SectionHeading>
        <p className="rounded-2xl border border-line bg-surface p-4 text-[15px] text-muted">The owner has never set up a sign-up link or a membership limit.</p>
      </section>
    )
  }
  const status = STATUS[enrollment.status]

  return (
    <section aria-labelledby="enrollment-admin-heading">
      <SectionHeading id="enrollment-admin-heading">Public sign-up</SectionHeading>
      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[15px] font-medium">
            {enrollment.limit === null ? `${enrollment.active} in, no limit` : `${enrollment.active} of ${enrollment.limit} places taken`}
          </p>
          <span data-testid="admin-enrollment-status" className={cn('rounded-full px-2.5 py-0.5 text-xs font-semibold', status.tone)}>
            {status.label}
          </span>
        </div>
        {enrollment.status !== 'disabled' && !deleted && (
          <div className="mt-3 flex flex-wrap gap-2">
            {enrollment.status === 'open' && (
              <Button variant="secondary" size="sm" onClick={() => setAction('close')}>
                Close sign-up
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => setAction('rotate')}>
              Replace link
            </Button>
            <Button variant="ghost" size="sm" className="text-danger hover:text-danger" onClick={() => setAction('disable')}>
              Switch off
            </Button>
          </div>
        )}
      </div>

      <ReasonPrompt
        open={action !== null}
        onClose={() => setAction(null)}
        title={action ? COPY[action].title : ''}
        {...(action ? { description: COPY[action].description } : {})}
        confirmLabel={action ? COPY[action].confirm : 'Confirm'}
        danger
        onConfirm={async (reason) => {
          if (!action) return
          await adminApi.updateEnrollment(projectId, action, reason)
          await queryClient.invalidateQueries({ queryKey: adminKeys.enrollment(projectId) })
          await queryClient.invalidateQueries({ queryKey: adminKeys.project(projectId) })
          toast.success('Done. It’s in the audit log.')
        }}
      />
    </section>
  )
}
