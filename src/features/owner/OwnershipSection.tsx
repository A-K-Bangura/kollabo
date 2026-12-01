import type { OwnershipDto } from '@shared/types'
import { formatOneTimeSecretInput } from '@shared/one-time-secret'
import { useQueryClient } from '@tanstack/react-query'
import { Check, Copy, Crown, KeyRound } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { PromptDialog } from '@/components/ui/Dialog'
import { InlineAlert } from '@/components/ui/feedback'
import { SelectField, TextField } from '@/components/ui/fields'
import { useProjectKeys, useProjectScope } from '@/features/scope/useScope'
import { useMemberLookup, useMembersQuery } from '@/features/team/hooks'
import { ownerApi } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'
import { timeUntil } from '@/lib/dates'
import { NewSecretFields } from './NewSecretFields'
import { OwnerPinDialog } from './OwnerPinDialog'
import { useOwnershipQuery } from './hooks'
import { newSecretProblem } from './secret'

type Dialog = 'transfer' | 'cancel' | 'change' | 'setup' | 'accept' | null

/** One-time code, shown once, to be handed over privately. */
function SecretReveal({ secret, onDone }: { secret: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  return (
    <PromptDialog
      open
      onClose={onDone}
      title="Give this code to them privately"
      description="Send it in a direct message or tell them in person: not in this Collabo, not in a link, not where others can read it. It works once, for 24 hours, and only for the person you chose. We can’t show it again."
      confirmLabel="I’ve passed it on"
      cancelLabel={null}
      onConfirm={onDone}
    >
      <p data-testid="acceptance-secret" className="select-all rounded-xl border border-line bg-raised px-4 py-3 text-center font-mono text-lg font-semibold tracking-[0.04em] whitespace-nowrap">
        {secret}
      </p>
      <Button
        variant="secondary"
        onClick={async () => {
          if (await copyToClipboard(secret)) {
            setCopied(true)
            toast.success('Code copied')
          } else toast.error('Couldn’t copy automatically. Select the code and copy it by hand.')
        }}
      >
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
        {copied ? 'Copied' : 'Copy code'}
      </Button>
    </PromptDialog>
  )
}

/**
 * Who owns this Collabo and what only they can do. The owner is one person, shown to everyone as a
 * badge. Being the owner is not "being the person who picked that name": every sensitive action asks
 * for the owner's PIN or passphrase again, and the project code alone can never take it over.
 */
export function OwnershipSection() {
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const queryClient = useQueryClient()
  const ownership = useOwnershipQuery()
  const { find, activeMembers } = useMemberLookup()
  const { refetch: refetchMembers } = useMembersQuery()
  const [dialog, setDialog] = useState<Dialog>(null)
  const [recipientId, setRecipientId] = useState('')
  const [secret, setSecret] = useState('')
  const [confirm, setConfirm] = useState('')
  const [code, setCode] = useState('')
  const [revealed, setRevealed] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const me = scope.me
  const data: OwnershipDto | undefined = ownership.data
  if (!data) return null

  const owner = find(data.ownerMemberId)
  const iAmOwner = me !== null && me.id === data.ownerMemberId
  const iAmRecipient = me !== null && data.transfer?.recipientMemberId === me.id
  const close = () => {
    setDialog(null)
    setSecret('')
    setConfirm('')
    setCode('')
    setRecipientId('')
    setError(null)
  }
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: keys.ownership })
    await refetchMembers()
  }

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
      await refresh()
      close()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Something went wrong. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby="ownership-heading" className="mb-8">
      <h2 id="ownership-heading" className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
        Ownership
      </h2>
      <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
        <p className="flex items-center gap-2 text-[15px]">
          <Crown className="size-4 text-muted" aria-hidden />
          {owner ? (
            <span>
              <strong className="font-semibold">{owner.name}</strong> owns this Collabo.
            </span>
          ) : (
            <span>Nobody has been confirmed as owner yet.</span>
          )}
        </p>

        {data.state === 'unresolved' && (
          <InlineAlert tone="warn">
            This Collabo existed before owners did, and nobody can prove who started it. A platform administrator needs to confirm the owner. Everything else keeps working.
          </InlineAlert>
        )}
        {data.state === 'setup_required' && (
          <>
            <p className="text-sm text-muted">
              {iAmOwner
                ? 'You’re the owner, but your PIN isn’t set up yet. A platform administrator gives you a one-time setup code to do that safely.'
                : `${owner?.name ?? 'The owner'} still needs to finish setting up. Until then, owner-only actions are paused.`}
            </p>
            {iAmOwner && (
              <Button className="self-start" onClick={() => setDialog('setup')}>
                <KeyRound className="size-4" aria-hidden />
                Finish setup
              </Button>
            )}
          </>
        )}

        {data.transfer && (
          <div className="rounded-xl bg-raised p-3 text-[15px]" data-testid="pending-transfer">
            <p>
              Ownership is being offered to <strong className="font-semibold">{data.transfer.recipientName}</strong> by {data.transfer.initiatorName}.
              <span className="text-muted"> The offer ends {timeUntil(data.transfer.expiresAt)}.</span>
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {iAmRecipient && <Button onClick={() => setDialog('accept')}>Accept ownership</Button>}
              {iAmOwner && (
                <Button variant="secondary" onClick={() => setDialog('cancel')}>
                  Cancel the offer
                </Button>
              )}
            </div>
          </div>
        )}

        {data.state === 'established' && iAmOwner && (
          <div className="flex flex-wrap gap-2">
            {!data.transfer && (
              <Button variant="secondary" onClick={() => setDialog('transfer')} disabled={activeMembers.length < 2}>
                Hand over ownership
              </Button>
            )}
            <Button variant="secondary" onClick={() => setDialog('change')}>
              Change my PIN
            </Button>
          </div>
        )}
        {data.state === 'established' && !iAmOwner && (
          <p className="text-sm text-muted">
            Only the owner can hand the Collabo over or change what it sends, and they have to enter their PIN to do it. Picking their name is not enough.
          </p>
        )}
      </div>

      {/* Hand over: PIN + who. */}
      <OwnerPinDialog
        open={dialog === 'transfer'}
        onClose={close}
        action="transfer.start"
        title="Hand over ownership"
        description="Nothing changes until they accept. You stay the owner until then, and you can cancel the offer."
        confirmLabel="Create the offer"
        confirmDisabled={recipientId === ''}
        onProven={async (proof) => {
          const result = await ownerApi.startTransfer(me!.id, proof, recipientId)
          setRevealed(result.acceptanceSecret)
          await refresh()
          setRecipientId('')
        }}
      >
        <SelectField label="Who should become the owner?" value={recipientId} onChange={(event) => setRecipientId(event.target.value)}>
          <option value="">Choose a person</option>
          {activeMembers
            .filter((member) => member.id !== data.ownerMemberId)
            .map((member) => (
              <option key={member.id} value={member.id}>
                {member.name}
              </option>
            ))}
        </SelectField>
      </OwnerPinDialog>
      {revealed && <SecretReveal secret={revealed} onDone={() => setRevealed(null)} />}

      <OwnerPinDialog
        open={dialog === 'cancel'}
        onClose={close}
        action="transfer.cancel"
        title="Cancel the offer?"
        description="They won’t be able to accept it any more."
        confirmLabel="Cancel the offer"
        onProven={async (proof) => {
          await ownerApi.cancelTransfer(me!.id, proof, data.transfer!.id)
          await refresh()
        }}
      />

      <OwnerPinDialog
        open={dialog === 'change'}
        onClose={close}
        action="pin.change"
        title="Change your PIN"
        description="Any ownership offer that is waiting is withdrawn, and you’d offer it again."
        confirmLabel="Change PIN"
        confirmDisabled={newSecretProblem(secret, confirm) !== null}
        onProven={async (proof) => {
          await ownerApi.changeSecret(me!.id, proof, secret)
          toast.success('PIN changed')
          setSecret('')
          setConfirm('')
          await refresh()
        }}
      >
        <NewSecretFields secret={secret} confirm={confirm} onSecret={setSecret} onConfirm={setConfirm} />
      </OwnerPinDialog>

      {/* Accept: the code they were given + their own new PIN. */}
      <PromptDialog
        open={dialog === 'accept'}
        onClose={close}
        title="Accept ownership"
        description="Enter the code you were given privately, and choose your own PIN or passphrase. Having the name isn’t enough: the code is what proves it’s you."
        confirmLabel="Become the owner"
        confirmDisabled={code.length < 23 || newSecretProblem(secret, confirm) !== null}
        loading={busy}
        onConfirm={() =>
          void run(async () => {
            await ownerApi.acceptTransfer(me!.id, data.transfer!.id, code, secret)
            toast.success('You’re now the owner')
          })
        }
      >
        <TextField label="Code you were given" value={code} onChange={(event) => setCode(formatOneTimeSecretInput(event.target.value))} autoComplete="off" spellCheck={false} placeholder="K7QM2-XPA9W-TH4RJ-8DNCE" />
        <NewSecretFields secret={secret} confirm={confirm} onSecret={setSecret} onConfirm={setConfirm} label="Your new PIN or passphrase" />
        {error && <InlineAlert>{error}</InlineAlert>}
      </PromptDialog>

      {/* First setup, authorised by an administrator. */}
      <PromptDialog
        open={dialog === 'setup'}
        onClose={close}
        title="Finish setting up"
        description="Enter the one-time setup code a platform administrator gave you, and choose your PIN or passphrase."
        confirmLabel="Finish setup"
        confirmDisabled={code.length < 23 || newSecretProblem(secret, confirm) !== null}
        loading={busy}
        onConfirm={() =>
          void run(async () => {
            await ownerApi.completeSetup(me!.id, code, secret)
            toast.success('You’re all set up')
          })
        }
      >
        <TextField label="Setup code" value={code} onChange={(event) => setCode(formatOneTimeSecretInput(event.target.value))} autoComplete="off" spellCheck={false} placeholder="K7QM2-XPA9W-TH4RJ-8DNCE" />
        <NewSecretFields secret={secret} confirm={confirm} onSecret={setSecret} onConfirm={setConfirm} />
        {error && <InlineAlert>{error}</InlineAlert>}
      </PromptDialog>
    </section>
  )
}
