import type { AdminSetupGrantResponse } from '@shared/types'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { format, parseISO } from 'date-fns'
import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { PromptDialog } from '@/components/ui/Dialog'
import { ErrorState, InlineAlert, Skeleton } from '@/components/ui/feedback'
import { SelectField } from '@/components/ui/fields'
import { adminApi } from '@/lib/adminApi'
import { copyToClipboard } from '@/lib/clipboard'
import { adminKeys } from './hooks'
import { ReasonPrompt } from './ReasonPrompt'
import { SectionHeading } from './ui'

type Action = 'assign' | 'grant' | 'reset' | 'cancel' | null

const EVENT_TEXT: Record<string, string> = {
  created: 'Created the Collabo and became owner',
  legacy_assigned: 'Assigned as owner by the upgrade (the only member)',
  admin_assigned: 'Named owner by an administrator',
  setup_granted: 'Administrator issued a setup code',
  credential_set: 'Owner PIN set',
  credential_reset: 'Owner PIN reset by an administrator',
  secret_changed: 'Owner changed their PIN',
  transfer_started: 'Ownership offered',
  transfer_cancelled: 'Ownership offer cancelled',
  transfer_expired: 'Ownership offer expired',
  transfer_accepted: 'Ownership handed over',
  owner_locked: 'Owner actions locked after wrong PIN attempts',
  proof_issued: 'Owner entered their PIN',
}

/** One-time setup code, shown once. */
function CodeReveal({ grant, onDone }: { grant: AdminSetupGrantResponse; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  return (
    <PromptDialog
      open
      onClose={onDone}
      title="Hand over this setup code"
      description={`Give it to ${grant.ownership.ownerName ?? 'the owner'} privately (not in the Collabo). It works once, until ${format(parseISO(grant.expiresAt), 'MMM d, h:mm a')}. It’s shown only now and is not stored in readable form.`}
      confirmLabel="I’ve passed it on"
      cancelLabel={null}
      onConfirm={onDone}
    >
      <p data-testid="setup-code" className="select-all rounded-xl border border-line bg-raised px-4 py-3 text-center font-mono text-lg font-semibold tracking-[0.04em] whitespace-nowrap">
        {grant.setupSecret}
      </p>
      <Button
        variant="secondary"
        onClick={async () => {
          if (await copyToClipboard(grant.setupSecret)) {
            setCopied(true)
            toast.success('Code copied')
          }
        }}
      >
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
        {copied ? 'Copied' : 'Copy code'}
      </Button>
    </PromptDialog>
  )
}

/** Who owns this Collabo, how it got there, and the ways an administrator can step in (always with a reason, always audited). */
export function AdminOwnershipPanel({ projectId, deleted }: { projectId: string; deleted: boolean }) {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: adminKeys.ownership(projectId), queryFn: () => adminApi.ownership(projectId) })
  const [action, setAction] = useState<Action>(null)
  const [memberId, setMemberId] = useState('')
  const [grant, setGrant] = useState<AdminSetupGrantResponse | null>(null)

  if (query.isPending) return <Skeleton className="h-40 w-full" />
  if (query.isError) return <ErrorState message="Couldn’t load ownership." onRetry={() => void query.refetch()} />
  const data = query.data
  const refresh = () => Promise.all([queryClient.invalidateQueries({ queryKey: adminKeys.ownership(projectId) }), queryClient.invalidateQueries({ queryKey: adminKeys.ownershipQueue })])
  const done = async (result?: AdminSetupGrantResponse) => {
    if (result) setGrant(result)
    await refresh()
  }
  const live = data.candidates.filter((candidate) => candidate.isActive)

  return (
    <section aria-labelledby="ownership-admin-heading">
      <SectionHeading id="ownership-admin-heading">Ownership</SectionHeading>
      <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
        <p className="text-[15px]">
          {data.state === 'unresolved' && <><strong className="font-semibold">Owner not confirmed.</strong> V2 recorded no creator, so nobody can prove who started this Collabo. Choose the owner.</>}
          {data.state === 'setup_required' && <><strong className="font-semibold">{data.ownerName}</strong> is the owner but has not set a PIN yet.</>}
          {data.state === 'established' && <><strong className="font-semibold">{data.ownerName}</strong> is the owner, with a PIN set.</>}
        </p>
        {data.state === 'unresolved' && data.candidates[0] && (
          <p className="text-sm text-muted">Earliest member listed: {data.candidates[0].name} (a hint only, not proof).</p>
        )}
        {data.pendingSetup && (
          <p className="text-sm text-muted">
            A setup code is waiting ({data.pendingSetup.attemptsLeft} tries left, until {format(parseISO(data.pendingSetup.expiresAt), 'MMM d, h:mm a')}). Issuing another replaces it.
          </p>
        )}
        {data.transfer && (
          <InlineAlert tone="warn">
            {data.transfer.initiatorName} has offered ownership to {data.transfer.recipientName} (ends {format(parseISO(data.transfer.expiresAt), 'MMM d, h:mm a')}).
          </InlineAlert>
        )}
        {deleted && <p className="text-sm text-muted">Recover this Collabo before changing its ownership.</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" disabled={deleted} onClick={() => setAction('assign')}>
            {data.state === 'unresolved' ? 'Choose the owner' : 'Name a different owner'}
          </Button>
          {data.state === 'setup_required' && (
            <Button disabled={deleted} onClick={() => setAction('grant')}>Issue a setup code</Button>
          )}
          {data.state === 'established' && (
            <Button variant="secondary" disabled={deleted} onClick={() => setAction('reset')}>Reset owner PIN</Button>
          )}
          {data.transfer && (
            <Button variant="secondary" disabled={deleted} onClick={() => setAction('cancel')}>Cancel the offer</Button>
          )}
        </div>
        <details>
          <summary className="cursor-pointer text-sm font-medium text-muted">Ownership history ({data.history.length})</summary>
          <ol className="mt-2 flex flex-col gap-1.5 text-sm">
            {data.history.map((entry) => (
              <li key={entry.id} className="flex flex-col">
                <span>
                  {EVENT_TEXT[entry.event] ?? entry.event}
                  {entry.toName && ` · ${entry.toName}`}
                  {entry.fromName && entry.toName && entry.fromName !== entry.toName && ` (from ${entry.fromName})`}
                </span>
                <span className="text-muted">
                  {format(parseISO(entry.createdAt), 'MMM d, yyyy h:mm a')}
                  {entry.actorName && ` · ${entry.actorName}`}
                  {entry.reason && ` · ${entry.reason}`}
                </span>
              </li>
            ))}
          </ol>
        </details>
      </div>

      <ReasonPrompt
        open={action === 'assign'}
        onClose={() => { setAction(null); setMemberId('') }}
        title={data.state === 'unresolved' ? 'Choose the owner' : 'Name a different owner'}
        description="They become the owner but can’t act as owner until they set a PIN with a one-time code you’ll be shown once. Any waiting offer is cancelled."
        confirmLabel="Name them owner"
        confirmDisabled={memberId === ''}
        onConfirm={async (reason) => done(await adminApi.assignOwner(projectId, memberId, reason))}
      >
        <SelectField label="Who owns this Collabo?" value={memberId} onChange={(event) => setMemberId(event.target.value)}>
          <option value="">Choose a person</option>
          {live.map((candidate) => (
            <option key={candidate.memberId} value={candidate.memberId}>{candidate.name}</option>
          ))}
        </SelectField>
      </ReasonPrompt>
      <ReasonPrompt open={action === 'grant'} onClose={() => setAction(null)} title="Issue a setup code" description={`A one-time code for ${data.ownerName} to set their PIN. The previous one, if any, stops working.`} confirmLabel="Issue code" onConfirm={async (reason) => done(await adminApi.issueSetupCode(projectId, reason))} />
      <ReasonPrompt open={action === 'reset'} onClose={() => setAction(null)} title="Reset the owner’s PIN?" description="The PIN can’t be recovered, only replaced: the old one stops working at once, any waiting offer is cancelled, and a one-time code lets them choose a new one." confirmLabel="Reset PIN" danger onConfirm={async (reason) => done(await adminApi.resetOwnerSecret(projectId, reason))} />
      <ReasonPrompt open={action === 'cancel'} onClose={() => setAction(null)} title="Cancel the ownership offer?" description="The recipient will no longer be able to accept it." confirmLabel="Cancel the offer" danger onConfirm={async (reason) => { await adminApi.cancelOwnershipTransfer(projectId, reason); await done() }} />
      {grant && <CodeReveal grant={grant} onDone={() => setGrant(null)} />}
    </section>
  )
}
