import { JOB_STATUSES } from '@shared/constants'
import { explainProviderCode } from '@shared/provider-errors'
import type { AdminConnectionCheckDto, AdminJobDto } from '@shared/types'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { format, parseISO } from 'date-fns'
import { useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/layout/PageHeader'
import { Button } from '@/components/ui/Button'
import { ErrorState, InlineAlert, Skeleton } from '@/components/ui/feedback'
import { SelectField } from '@/components/ui/fields'
import { adminApi } from '@/lib/adminApi'
import { adminKeys } from './hooks'
import { ReasonPrompt } from './ReasonPrompt'
import { AdminRefresh, Stat } from './ui'

type Action = { kind: 'pause' | 'resume' | 'daily' | 'dispatch' } | { kind: 'retry' | 'cancel'; job: AdminJobDto } | null

const HEALTH_TEXT: Record<string, string> = {
  ok: 'The provider is working.',
  auth_failed: 'The provider rejected our API key. Check ZIPH_API_KEY.',
  plan_expired: 'The provider says the WhatsApp plan has expired. Renew it, then resume.',
  channel_disconnected: 'The WhatsApp channel is disconnected. Reconnect a device in the Ziph dashboard, then resume.',
  quota_exhausted: 'The WhatsApp message allowance is used up. Add allowance, then resume.',
  misconfigured: 'Collabo cannot talk to the provider with its current settings (see the last error). Fix the setting and redeploy, then resume.',
}
const MODE_TEXT = { off: 'Off: nothing is sent', dry_run: 'Dry run: nothing leaves the server', live: 'Live' } as const

/** Everything about outgoing WhatsApp: provider health, the queue, recent messages, and the controls. Numbers are masked and message text is never shown. */
export function MessagesPage() {
  const queryClient = useQueryClient()
  const overview = useQuery({ queryKey: adminKeys.notifications, queryFn: adminApi.notifications })
  const [status, setStatus] = useState('all')
  const jobs = useQuery({
    queryKey: [...adminKeys.jobs, 'page', status],
    queryFn: () => adminApi.jobs({ status, limit: 30 }),
    placeholderData: keepPreviousData,
  })
  const [action, setAction] = useState<Action>(null)
  const [testing, setTesting] = useState(false)
  const [check, setCheck] = useState<AdminConnectionCheckDto | null>(null)
  const refreshAll = () => Promise.all([queryClient.invalidateQueries({ queryKey: adminKeys.notifications }), queryClient.invalidateQueries({ queryKey: adminKeys.jobs })])

  const view = overview.data
  return (
    <>
      <PageHeader title="Messages" subtitle="WhatsApp notifications, from queue to provider.">
        <AdminRefresh onRefresh={() => refreshAll()} refreshing={overview.isFetching} updatedAt={overview.dataUpdatedAt} />
      </PageHeader>
      {overview.isPending ? (
        <Skeleton className="h-48 w-full" />
      ) : overview.isError ? (
        <ErrorState message="Couldn’t load messaging." onRetry={() => void overview.refetch()} />
      ) : (
        <div className="flex flex-col gap-6">
          {view!.config.sendMode !== 'live' && <InlineAlert tone="warn">{MODE_TEXT[view!.config.sendMode]}. Set ZIPH_SEND_ENABLED=true only after the checklist in the README.</InlineAlert>}
          {view!.config.appUrl.status !== 'ok' && (
            <InlineAlert tone="warn">
              {explainProviderCode(`APP_URL_${view!.config.appUrl.status.toUpperCase()}`)} Until then nothing is sent: messages wait in the queue, and tasks and teams carry on as usual.
            </InlineAlert>
          )}
          {view!.config.ignoredSettings.length > 0 && (
            <InlineAlert tone="warn">
              These settings are set but unusable, so they’re being ignored: {view!.config.ignoredSettings.join(', ')}. Fix them in Vercel → Environment Variables and redeploy.
            </InlineAlert>
          )}
          {view!.platform.paused && <InlineAlert tone="warn">Sending is paused{view!.platform.pausedReason ? `: ${view!.platform.pausedReason}` : ''}.</InlineAlert>}
          {view!.platform.providerHealth !== 'ok' && (
            <InlineAlert>
              {HEALTH_TEXT[view!.platform.providerHealth]} Last error {view!.platform.lastErrorCode ?? '—'}{view!.platform.lastRequestId ? ` (request ${view!.platform.lastRequestId})` : ''}.
              {explainProviderCode(view!.platform.lastErrorCode) ? ` ${explainProviderCode(view!.platform.lastErrorCode)}` : ''}
            </InlineAlert>
          )}

          <section aria-label="Queue" className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat label="Waiting" value={view!.queue.queued + view!.queue.leased} hint={view!.queue.oldestQueuedAt ? `oldest ${format(parseISO(view!.queue.oldestQueuedAt), 'MMM d, h:mm a')}` : undefined} />
            <Stat label="Accepted by provider" value={view!.provider.accepted + view!.provider.processing} hint="Accepted is not delivered" />
            <Stat label="Delivered / read" value={view!.provider.delivered + view!.provider.read} />
            <Stat label="Failed" value={view!.queue.failed + view!.provider.failed} tone={view!.queue.failed + view!.provider.failed > 0 ? 'warn' : undefined} />
            <Stat label="Unresolved" value={view!.queue.uncertain} tone={view!.queue.uncertain > 0 ? 'warn' : undefined} hint="May or may not have been sent" />
            <Stat label="Cancelled" value={view!.queue.cancelled} />
          </section>

          <section aria-label="Controls" className="flex flex-wrap gap-2">
            {view!.platform.paused || view!.platform.providerHealth !== 'ok' ? (
              <Button onClick={() => setAction({ kind: 'resume' })}>Resume sending</Button>
            ) : (
              <Button variant="secondary" onClick={() => setAction({ kind: 'pause' })}>Pause all sending</Button>
            )}
            <Button variant="secondary" onClick={() => setAction({ kind: 'dispatch' })}>Send what’s due now</Button>
            <Button variant="secondary" onClick={() => setAction({ kind: 'daily' })}>Run the daily job now</Button>
            <Button
              variant="secondary"
              loading={testing}
              onClick={() => {
                setTesting(true)
                setCheck(null)
                adminApi
                  .testConnection()
                  .then(setCheck)
                  .catch((error: Error) => toast.error(error.message))
                  .finally(() => setTesting(false))
              }}
            >
              Test the connection
            </Button>
          </section>
          {check && (
            check.ok ? (
              <p role="status" className="rounded-xl bg-success-soft p-3.5 text-[15px] text-success">
                Connected to {check.provider}: the key was accepted. Nothing was sent.{check.sendMode !== 'live' ? ' Sending itself is still switched off.' : ''}
              </p>
            ) : (
              <InlineAlert>
                The connection to {check.provider} is not working: {check.code}
                {check.http ? ` (HTTP ${check.http})` : ''}. {explainProviderCode(check.code) ?? 'No further detail is available.'} Nothing was sent.
              </InlineAlert>
            )
          )}
          <p className="text-sm text-muted">
            Last daily run: {view!.lastDailyRun ? format(parseISO(view!.lastDailyRun.at), 'MMM d, h:mm a') : 'never'} · provider {view!.config.provider} · key {view!.config.apiKeyConfigured ? 'set' : 'not set'} · channel {view!.config.channelConfigured ? 'set' : 'default'} · cron secret {view!.config.cronSecretConfigured ? 'set' : 'not set'} · links to {view!.config.appUrl.host ?? 'nothing (not set)'}
          </p>

          <section aria-label="Recent messages">
            <div className="mb-2 flex items-end justify-between gap-3">
              <h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Recent messages</h2>
              <SelectField label="Show" className="w-44" value={status} onChange={(event) => setStatus(event.target.value)}>
                <option value="all">All</option>
                {JOB_STATUSES.map((value) => (
                  <option key={value} value={value}>{value}</option>
                ))}
              </SelectField>
            </div>
            {jobs.data && jobs.data.items.length === 0 ? (
              <p className="rounded-2xl border border-line bg-surface p-4 text-sm text-muted">No messages{status === 'all' ? ' yet' : ` that are ${status}`}.</p>
            ) : (
              <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
                {jobs.data?.items.map((job) => (
                  <li key={job.id} className="flex flex-col gap-1 px-4 py-3">
                    <span className="text-[15px] font-medium">
                      {job.event === 'verification_otp' ? 'Verification code' : job.event} · {job.memberName}
                      <span className="font-normal text-muted"> · {job.projectName}{job.taskTitle ? ` · ${job.taskTitle}` : ''}</span>
                    </span>
                    <span className="text-sm text-muted">
                      {job.status}{job.providerStatus ? ` → ${job.providerStatus}` : ''}{job.maybeSent && job.status !== 'submitted' ? ' · may have been sent' : ''}
                      {job.lastErrorCode ? ` · ${job.lastErrorCode}` : ''}{job.cancellationReason ? ` · ${job.cancellationReason}` : ''}
                      {` · ${job.destinationMasked ?? 'no number yet'} · ${job.attempts}/${job.maxAttempts} tries · ${format(parseISO(job.createdAt), 'MMM d, h:mm a')}`}
                    </span>
                    {explainProviderCode(job.lastErrorCode) && <span className="text-sm text-muted">{explainProviderCode(job.lastErrorCode)}</span>}
                    <span className="flex gap-2">
                      {(job.status === 'failed' || job.status === 'uncertain') && (
                        <Button size="sm" variant="secondary" onClick={() => setAction({ kind: 'retry', job })}>Retry safely</Button>
                      )}
                      {job.status === 'queued' && !job.maybeSent && (
                        <Button size="sm" variant="secondary" onClick={() => setAction({ kind: 'cancel', job })}>Cancel</Button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      <ReasonPrompt open={action?.kind === 'pause'} onClose={() => setAction(null)} title="Pause ALL outgoing WhatsApp?" description="Nothing is sent for anyone until you resume. Waiting messages are kept." confirmLabel="Pause sending" danger onConfirm={async (reason) => { await adminApi.pauseMessaging(reason); await refreshAll() }} />
      <ReasonPrompt open={action?.kind === 'resume'} onClose={() => setAction(null)} title="Resume sending?" description="Do this once the cause is fixed (plan renewed, channel reconnected, key corrected). Sending starts again with the next dispatch." confirmLabel="Resume" onConfirm={async (reason) => { await adminApi.resumeMessaging(reason); await refreshAll() }} />
      <ReasonPrompt open={action?.kind === 'dispatch'} onClose={() => setAction(null)} title="Send what’s due now?" description="Runs one bounded dispatch and checks on messages the provider accepted." confirmLabel="Send" onConfirm={async (reason) => { await adminApi.dispatchNow(reason); toast.success('Dispatch finished'); await refreshAll() }} />
      <ReasonPrompt open={action?.kind === 'daily'} onClose={() => setAction(null)} title="Run the daily job now?" description="Queues today’s reminders, sends what’s due, checks statuses and tidies up. Running it again is safe: nothing is ever queued or sent twice." confirmLabel="Run" onConfirm={async (reason) => { await adminApi.runDaily(reason); toast.success('Daily job finished'); await refreshAll() }} />
      <ReasonPrompt open={action?.kind === 'retry'} onClose={() => setAction(null)} title="Retry this message?" description="It’s sent again with the same provider key and the same text, so the recipient can’t get it twice. Consent is checked first." confirmLabel="Retry" onConfirm={async (reason) => { if (action?.kind === 'retry') { await adminApi.retryJob(action.job.id, reason); await refreshAll() } }} />
      <ReasonPrompt open={action?.kind === 'cancel'} onClose={() => setAction(null)} title="Cancel this message?" confirmLabel="Cancel message" danger onConfirm={async (reason) => { if (action?.kind === 'cancel') { await adminApi.cancelJob(action.job.id, reason); await refreshAll() } }} />
    </>
  )
}
