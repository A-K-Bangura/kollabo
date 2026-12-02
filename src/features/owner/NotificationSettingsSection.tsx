import { NOTIFICATION_CATEGORIES, type NotificationCategory } from '@shared/constants'
import type { NotificationSettingsDto } from '@shared/types'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import { InlineAlert } from '@/components/ui/feedback'
import { useProjectKeys, useProjectScope } from '@/features/scope/useScope'
import { notificationSettingsApi } from '@/lib/api'
import { cn } from '@/lib/cn'
import { OwnerPinDialog } from './OwnerPinDialog'
import { useNotificationSettingsQuery, useOwnershipQuery } from './hooks'

const LABELS: Record<NotificationCategory, { title: string; detail: string }> = {
  assignment: { title: 'New assignments', detail: 'When someone is assigned a task.' },
  upcoming: { title: 'Due tomorrow', detail: 'The day before a task is due, to people who haven’t finished it.' },
  overdue: { title: 'Missed deadlines', detail: 'Once, the day after a deadline passes, to people who haven’t finished it.' },
  completion: { title: 'Task completed', detail: 'Tells the owner when a whole task is finished.' },
}

/**
 * What this Collabo is allowed to send. Everyone can see it; only the owner can change it (with
 * their PIN). A category being on only means it MAY be sent: each person still has to have turned
 * WhatsApp messages on for themselves.
 */
export function NotificationSettingsSection() {
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const queryClient = useQueryClient()
  const settings = useNotificationSettingsQuery()
  const ownership = useOwnershipQuery()
  const [change, setChange] = useState<{ category: NotificationCategory; value: boolean } | null>(null)

  const data = settings.data
  if (!data) return null
  const iAmOwner = scope.me !== null && scope.me.id === ownership.data?.ownerMemberId && ownership.data.state === 'established'

  return (
    <section aria-labelledby="notify-heading" className="mb-8">
      <h2 id="notify-heading" className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
        What this Collabo sends
      </h2>
      <div className="flex flex-col gap-1 rounded-2xl border border-line bg-surface p-2">
        {data.paused && <InlineAlert tone="warn">An administrator has paused all messages for this Collabo.</InlineAlert>}
        {NOTIFICATION_CATEGORIES.map((category) => {
          const on = data.settings[category]
          return (
            <label key={category} className={cn('flex items-center gap-3 rounded-xl px-3 py-2.5', iAmOwner && 'cursor-pointer hover:bg-raised')}>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-medium">{LABELS[category].title}</span>
                <span className="block text-sm text-muted">{LABELS[category].detail}</span>
              </span>
              <input
                type="checkbox"
                role="switch"
                aria-label={LABELS[category].title}
                className="size-6 shrink-0"
                checked={on}
                disabled={!iAmOwner}
                onChange={(event) => setChange({ category, value: event.target.checked })}
              />
            </label>
          )
        })}
        <p className="px-3 pb-2 pt-1 text-sm text-muted">
          {iAmOwner
            ? 'You can change these with your owner PIN. People only get messages if they’ve turned WhatsApp on for themselves.'
            : 'Only the owner can change these. People only get messages if they’ve turned WhatsApp on for themselves.'}
        </p>
      </div>

      <OwnerPinDialog
        open={change !== null}
        onClose={() => setChange(null)}
        action="settings.update"
        title={change ? `${change.value ? 'Turn on' : 'Turn off'} “${LABELS[change.category].title}”?` : ''}
        description={change && !change.value ? 'Messages of this kind that are still waiting are cancelled.' : 'It only applies from now on.'}
        confirmLabel="Save"
        onProven={async (proof) => {
          if (!change) return
          const next: NotificationSettingsDto = await notificationSettingsApi.update(scope.me!.id, proof, { [change.category]: change.value })
          queryClient.setQueryData(keys.notificationSettings, { settings: next, paused: data.paused })
          toast.success('Saved')
        }}
      />
    </section>
  )
}
