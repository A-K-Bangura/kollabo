import { NOTIFICATION_CATEGORIES, type NotificationCategory } from '@shared/constants'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { format, parseISO } from 'date-fns'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { ErrorState, Skeleton } from '@/components/ui/feedback'
import { TextField } from '@/components/ui/fields'
import { adminApi } from '@/lib/adminApi'
import { adminKeys } from './hooks'
import { ReasonPrompt } from './ReasonPrompt'
import { SectionHeading } from './ui'

const LABEL: Record<NotificationCategory, string> = {
  assignment: 'New assignments',
  upcoming: 'Due tomorrow',
  overdue: 'Missed deadlines',
  completion: 'Task completed (to the owner)',
}

type Action = { kind: 'zone' } | { kind: 'clear'; memberId: string; name: string } | { kind: 'toggle'; category: NotificationCategory; value: boolean } | { kind: 'pause' } | null

/** A Collabo's WhatsApp numbers (masked), what it allows to be sent, and a switch to pause everything for it. */
export function AdminMessagingPanel({ projectId, deleted }: { projectId: string; deleted: boolean }) {
  const queryClient = useQueryClient()
  const contacts = useQuery({ queryKey: adminKeys.contacts(projectId), queryFn: () => adminApi.projectContacts(projectId) })
  const jobs = useQuery({ queryKey: [...adminKeys.jobs, projectId], queryFn: () => adminApi.jobs({ projectId, limit: 5 }) })
  const [action, setAction] = useState<Action>(null)
  const [settings, setSettings] = useState<Partial<Record<NotificationCategory, boolean>>>({})
  const [zone, setZone] = useState('')

  if (contacts.isPending) return <Skeleton className="h-32 w-full" />
  if (contacts.isError) return <ErrorState message="Couldn’t load messaging." onRetry={() => void contacts.refetch()} />
  const reload = () => Promise.all([queryClient.invalidateQueries({ queryKey: adminKeys.contacts(projectId) }), queryClient.invalidateQueries({ queryKey: adminKeys.jobs })])

  return (
    <section aria-labelledby="messaging-admin-heading">
      <SectionHeading id="messaging-admin-heading">WhatsApp messages</SectionHeading>
      <div className="flex flex-col gap-4 rounded-2xl border border-line bg-surface p-4">
        <div>
          <p className="mb-1 text-sm font-medium">What this Collabo allows</p>
          <div className="flex flex-wrap gap-2">
            {NOTIFICATION_CATEGORIES.map((category) => {
              const on = settings[category]
              return (
                <Button key={category} size="sm" variant="secondary" disabled={deleted} onClick={() => setAction({ kind: 'toggle', category, value: !(on ?? true) })}>
                  {LABEL[category]}
                </Button>
              )
            })}
          </div>
          <p className="mt-1 text-sm text-muted">Each button flips that category for the whole Collabo (people still need to have switched messages on themselves).</p>
        </div>

        <div>
          <p className="mb-1 text-sm font-medium">Numbers on file ({contacts.data.contacts.length})</p>
          {contacts.data.contacts.length === 0 ? (
            <p className="text-sm text-muted">Nobody here has set up WhatsApp.</p>
          ) : (
            <ul className="divide-y divide-line text-[15px]">
              {contacts.data.contacts.map((contact) => (
                <li key={contact.memberId} className="flex items-center gap-3 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{contact.memberName}</span>
                    <span className="block text-sm text-muted">
                      {contact.maskedPhone} · {contact.optedOutAt ? `opted out ${format(parseISO(contact.optedOutAt), 'MMM d')}` : 'receiving messages'}
                    </span>
                  </span>
                  <Button size="sm" variant="secondary" disabled={deleted} onClick={() => setAction({ kind: 'clear', memberId: contact.memberId, name: contact.memberName })}>
                    Clear
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {jobs.data && jobs.data.items.length > 0 && (
          <div>
            <p className="mb-1 text-sm font-medium">Latest messages</p>
            <ul className="text-sm text-muted">
              {jobs.data.items.map((job) => (
                <li key={job.id}>
                  {job.event} · {job.memberName} · {job.status}{job.providerStatus ? ` (${job.providerStatus})` : ''} · {format(parseISO(job.createdAt), 'MMM d, h:mm a')}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div>
          <p className="text-sm font-medium">Time zone for reminders</p>
          <p className="text-sm text-muted">
            “The day before” and “the day after” are this Collabo’s own calendar days in <strong className="font-medium text-ink">{contacts.data.timezone}</strong>.
          </p>
          <Button className="mt-2" size="sm" variant="secondary" disabled={deleted} onClick={() => { setZone(contacts.data.timezone); setAction({ kind: 'zone' }) }}>
            Change time zone
          </Button>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" disabled={deleted} onClick={() => setAction({ kind: 'pause' })}>Pause all messages for this Collabo</Button>
          <Button variant="secondary" disabled={deleted} onClick={() => void adminApi.resumeProjectMessaging(projectId).then(() => toast.success('Messages resumed')).catch((error: Error) => toast.error(error.message))}>
            Resume
          </Button>
        </div>
      </div>

      <ReasonPrompt
        open={action?.kind === 'clear'}
        onClose={() => setAction(null)}
        title={action?.kind === 'clear' ? `Clear ${action.name}’s number?` : ''}
        description="Use this when they can no longer read messages on it. Everything waiting for them is cancelled, and they start again like anyone new."
        confirmLabel="Clear number"
        danger
        onConfirm={async (reason) => {
          if (action?.kind !== 'clear') return
          await adminApi.clearContact(projectId, action.memberId, reason)
          await reload()
        }}
      />
      <ReasonPrompt
        open={action?.kind === 'toggle'}
        onClose={() => setAction(null)}
        title={action?.kind === 'toggle' ? `${action.value ? 'Turn on' : 'Turn off'} “${LABEL[action.category]}”?` : ''}
        confirmLabel="Save"
        onConfirm={async (reason) => {
          if (action?.kind !== 'toggle') return
          const next = await adminApi.updateProjectNotifications(projectId, { [action.category]: action.value }, reason)
          setSettings({ assignment: next.assignment, upcoming: next.upcoming, overdue: next.overdue, completion: next.completion })
          toast.success('Saved')
        }}
      />
      <ReasonPrompt
        open={action?.kind === 'zone'}
        onClose={() => setAction(null)}
        title="Change the time zone?"
        description="Reminders still waiting are withdrawn and queued again by the next daily run, dated in the new zone."
        confirmLabel="Change"
        confirmDisabled={zone.trim().length < 3}
        onConfirm={async (reason) => {
          await adminApi.setTimezone(projectId, zone.trim(), reason)
          toast.success('Time zone changed')
          await reload()
        }}
      >
        <TextField label="IANA time zone" value={zone} onChange={(event) => setZone(event.target.value)} hint="For example Africa/Freetown, Europe/London, America/New_York" autoComplete="off" />
      </ReasonPrompt>
      <ReasonPrompt
        open={action?.kind === 'pause'}
        onClose={() => setAction(null)}
        title="Pause all messages for this Collabo?"
        description="Nothing is sent for it, and nothing new is queued, until you resume. Messages already waiting are kept and sent after a resume if they’re still useful."
        confirmLabel="Pause"
        danger
        onConfirm={async (reason) => {
          await adminApi.pauseProjectMessaging(projectId, reason)
          toast.success('Messages paused')
        }}
      />
    </section>
  )
}
