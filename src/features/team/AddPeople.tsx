import { zodResolver } from '@hookform/resolvers/zod'
import { LIMITS } from '@shared/constants'
import { personNameSchema } from '@shared/schemas'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { Button } from '@/components/ui/Button'
import { TextAreaField, TextField } from '@/components/ui/fields'
import { CredentialDialog, type RevealedCode } from '@/features/managed/CredentialReveal'
import { OwnerPinDialog } from '@/features/owner/OwnerPinDialog'
import { useProjectScope } from '@/features/scope/useScope'
import { useCanManage, useIsManaged } from '@/features/session/context'
import { ApiClientError } from '@/lib/api'
import { useAddMember, useAddMembers } from './hooks'
import { parseNameList } from './names'

const nameSchema = z.object({ name: personNameSchema })

type Pending = { names: string[]; many: boolean }

/**
 * One name, or a pasted list. The team has no size limit; one request just takes up to a couple of hundred names.
 *
 * In a Managed Collabo, or one whose owner has set up sign-up controls, adding people is the owner's alone and needs
 * their PIN: the first attempt is made without one (a Collaborative Collabo that never set controls up needs none),
 * and if the server says a PIN is needed the screen asks for it and tries once more. In a Managed Collabo everyone
 * added is given a personal access code, shown once.
 */
export function AddPeople() {
  const canManage = useCanManage()
  const managed = useIsManaged()
  const scope = useProjectScope()
  const add = useAddMember()
  const addMany = useAddMembers()
  const [bulk, setBulk] = useState(false)
  const [text, setText] = useState('')
  const [pin, setPin] = useState<Pending | null>(null)
  const [revealed, setRevealed] = useState<RevealedCode[] | null>(null)

  const form = useForm<z.infer<typeof nameSchema>>({
    resolver: zodResolver(nameSchema),
    defaultValues: { name: '' },
  })

  const parsed = parseNameList(text)
  const tooMany = parsed.names.length > LIMITS.membersPerRequest
  const problem =
    parsed.tooLong.length > 0
      ? `“${parsed.tooLong[0]!.slice(0, 20)}…” is too long to be a name.`
      : tooMany
        ? `Add up to ${LIMITS.membersPerRequest} people at a time.`
        : undefined

  if (!canManage) return null

  const showCodes = (codes: Array<{ name: string; code: string }>) => {
    if (codes.length > 0) setRevealed(codes)
  }

  /** Runs the add, with the owner's proof if there is one. Throws so the PIN dialog can show a refusal. */
  const run = async (pending: Pending, proof?: string): Promise<void> => {
    if (!pending.many) {
      const { member, credentials } = await add.mutateAsync({ name: pending.names[0]!, ...(proof ? { proof } : {}) })
      toast.success(`${member.name} was added`)
      form.reset()
      showCodes(credentials)
      return
    }
    const result = await addMany.mutateAsync({ names: pending.names, ...(proof ? { proof } : {}) })
    const added = result.members.length
    const skipped = result.skipped.length
    toast.success(
      skipped > 0
        ? `Added ${added}. ${skipped} already ${skipped === 1 ? 'was' : 'were'} here: ${result.skipped.slice(0, 3).join(', ')}${skipped > 3 ? '…' : ''}`
        : `Added ${added} ${added === 1 ? 'person' : 'people'}`,
    )
    setText('')
    if (skipped === 0) setBulk(false)
    showCodes(result.credentials ?? [])
  }

  const start = (pending: Pending) => {
    // A Managed Collabo always needs the PIN, so ask straight away rather than make a request that is sure to be refused.
    if (managed && scope.viewer !== 'admin') {
      setPin(pending)
      return
    }
    run(pending).catch((error: unknown) => {
      if (error instanceof ApiClientError && error.code === 'OWNER_PROOF_REQUIRED') setPin(pending)
    })
  }

  const addOne = form.handleSubmit(({ name }) => start({ names: [name], many: false }))
  const submitMany = () => {
    if (parsed.names.length === 0 || problem) return
    start({ names: parsed.names, many: true })
  }

  return (
    <div className="mt-4">
      {bulk ? (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            submitMany()
          }}
          className="flex flex-col gap-3"
        >
          <TextAreaField
            label="Add several people"
            hint="One name per line, or separated by commas. Paste a whole list if you have one."
            rows={5}
            autoFocus
            value={text}
            onChange={(event) => setText(event.target.value)}
            error={problem}
          />
          <div className="flex items-center justify-between gap-3">
            <Button variant="ghost" onClick={() => setBulk(false)}>
              Add one at a time
            </Button>
            <Button type="submit" loading={addMany.isPending} disabled={parsed.names.length === 0 || !!problem}>
              {parsed.names.length > 0
                ? `Add ${parsed.names.length} ${parsed.names.length === 1 ? 'person' : 'people'}`
                : 'Add people'}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <form onSubmit={addOne} noValidate className="flex items-start gap-2">
            <div className="flex-1">
              <TextField
                label="Add a teammate"
                placeholder="Name"
                autoComplete="off"
                error={form.formState.errors.name?.message}
                {...form.register('name')}
              />
            </div>
            <Button type="submit" loading={add.isPending} className="mt-7">
              Add
            </Button>
          </form>
          <Button variant="ghost" size="sm" className="mt-1" onClick={() => setBulk(true)}>
            Add several at once
          </Button>
        </>
      )}
      {managed && (
        <p className="mt-2 text-sm text-muted">Each person you add gets their own access code, shown once for you to hand over privately.</p>
      )}

      <OwnerPinDialog
        open={pin !== null}
        onClose={() => setPin(null)}
        action="members.add"
        title={pin && pin.names.length > 1 ? `Add ${pin.names.length} people?` : `Add ${pin?.names[0] ?? 'them'}?`}
        description="Adding people to this Collabo needs your owner PIN or passphrase."
        confirmLabel="Add"
        onProven={async (proof) => {
          if (pin) await run(pin, proof)
        }}
      />
      <CredentialDialog
        open={revealed !== null}
        onClose={() => setRevealed(null)}
        title={revealed && revealed.length > 1 ? 'Their access codes' : 'Their access code'}
        intro="Give each person their code privately. It is the only way in for them."
        codes={revealed ?? []}
      />
    </div>
  )
}
