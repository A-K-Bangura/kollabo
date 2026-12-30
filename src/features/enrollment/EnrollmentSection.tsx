import { LIMITS } from '@shared/constants'
import type { EnrollmentUpdateInput } from '@shared/schemas'
import type { EnrollmentDto } from '@shared/types'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { InlineAlert } from '@/components/ui/feedback'
import { TextAreaField, TextField } from '@/components/ui/fields'
import { OwnerPinDialog } from '@/features/owner/OwnerPinDialog'
import { useProjectKeys, useProjectScope } from '@/features/scope/useScope'
import { useCurrentProject } from '@/features/session/context'
import { enrollmentApi } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'
import { cn } from '@/lib/cn'
import { joinUrl } from './link'

type Change = { title: string; description: string; confirmLabel: string; input: Omit<EnrollmentUpdateInput, 'expectedVersion'> }

const STATUS_TEXT: Record<EnrollmentDto['status'], { label: string; tone: string }> = {
  open: { label: 'Open', tone: 'bg-success-soft text-success' },
  closed: { label: 'Closed', tone: 'bg-raised text-muted' },
  full: { label: 'Full', tone: 'bg-warn-soft text-warn' },
  disabled: { label: 'Off', tone: 'bg-raised text-muted' },
}

/** The public words and the limit. Remounted (keyed by version) whenever the saved settings change. */
function SettingsForm({ enrollment, onSave }: { enrollment: EnrollmentDto; onSave: (input: Change['input']) => void }) {
  const [limit, setLimit] = useState(enrollment.limit === null ? '' : String(enrollment.limit))
  const [title, setTitle] = useState(enrollment.title ?? '')
  const [description, setDescription] = useState(enrollment.description ?? '')
  const [guidelines, setGuidelines] = useState(enrollment.guidelines ?? '')
  const [problem, setProblem] = useState<string | null>(null)

  const save = () => {
    const wanted = limit.trim() === '' ? null : Number(limit)
    if (wanted !== null && (!Number.isInteger(wanted) || wanted < 1)) {
      setProblem('Use a whole number of people, or leave it empty for no limit.')
      return
    }
    if (wanted !== null && wanted < enrollment.active) {
      setProblem(`${enrollment.active} ${enrollment.active === 1 ? 'person is' : 'people are'} already in, so the limit can’t be lower than that.`)
      return
    }
    setProblem(null)
    onSave({ limit: wanted, title: title.trim(), description: description.trim(), guidelines: guidelines.trim() })
  }

  return (
    <div className="mt-4 flex flex-col gap-4 border-t border-line pt-4">
      <TextField
        label="Most people allowed (organiser included)"
        inputMode="numeric"
        value={limit}
        onChange={(event) => setLimit(event.target.value.replace(/[^0-9]/g, ''))}
        placeholder="No limit"
        hint={`${enrollment.active} in now. The last place closes sign-up by itself.`}
        error={problem ?? undefined}
      />
      <TextField label="Title on the sign-up page (optional)" maxLength={LIMITS.enrollmentTitle + 10} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Defaults to the Collabo’s name" />
      <TextAreaField label="Description (optional)" rows={3} maxLength={LIMITS.enrollmentDescription + 20} value={description} onChange={(event) => setDescription(event.target.value)} hint="Shown to anyone with the link. Don’t put anything private here." />
      <TextAreaField label="Participation guidelines (optional)" rows={3} maxLength={LIMITS.enrollmentGuidelines + 20} value={guidelines} onChange={(event) => setGuidelines(event.target.value)} hint="People must tick to agree before they can join." />
      <Button variant="secondary" className="self-start" onClick={save}>
        Save settings
      </Button>
    </div>
  )
}

/**
 * The owner's controls for public sign-up and the membership limit. Everything here needs the owner's PIN, and
 * nothing here signs anyone out: closing or replacing the link only stops NEW people.
 */
export function EnrollmentSection() {
  const project = useCurrentProject()
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const queryClient = useQueryClient()
  const me = scope.me
  const isOwner = me !== null && project.ownerMemberId === me.id && project.ownershipState === 'established'
  const query = useQuery({
    queryKey: keys.enrollment,
    queryFn: () => enrollmentApi.get(me!.id),
    enabled: isOwner,
  })
  const [change, setChange] = useState<Change | null>(null)
  const [copied, setCopied] = useState(false)

  if (!isOwner) return null
  if (query.isPending) return null
  if (query.isError) {
    return (
      <section aria-labelledby="enroll-heading" className="mb-8">
        <InlineAlert>{query.error.message}</InlineAlert>
      </section>
    )
  }

  const enrollment = query.data
  const status = STATUS_TEXT[enrollment.status]
  const url = enrollment.token ? joinUrl(enrollment.token) : null
  const taken = enrollment.limit === null ? `${enrollment.active} in` : `${enrollment.active} of ${enrollment.limit} places taken`

  const copy = async () => {
    if (!url) return
    if (await copyToClipboard(url)) {
      setCopied(true)
      toast.success('Link copied')
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error('Couldn’t copy automatically. Select the link and copy it by hand.')
    }
  }

  return (
    <section aria-labelledby="enroll-heading" className="mb-8">
      <h2 id="enroll-heading" className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
        Sign-up link
      </h2>
      <div className="rounded-2xl border border-line bg-surface p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[15px] font-medium">{taken}</p>
          <span data-testid="enrollment-status" className={cn('rounded-full px-2.5 py-0.5 text-xs font-semibold', status.tone)}>
            {status.label}
          </span>
        </div>

        {enrollment.status === 'disabled' ? (
          <p className="mt-2 text-sm text-muted">
            Anyone with a link you share can join this Collabo, up to the limit you set. Nothing is switched on until you do it, and you can switch it off again at any time.
          </p>
        ) : (
          <>
            {url && (
              <div className="mt-3 flex items-center gap-2">
                <p data-testid="join-link" className="min-w-0 flex-1 select-all break-all rounded-xl bg-raised px-3 py-2 font-mono text-xs">
                  {url}
                </p>
                <Button variant="secondary" size="sm" onClick={() => void copy()} aria-label="Copy sign-up link">
                  {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </div>
            )}
            {enrollment.status === 'full' && (
              <p className="mt-2 text-sm text-muted">Every place is taken, so the link is closed. Raise the limit or remove someone, then open it again.</p>
            )}
            {enrollment.status === 'closed' && <p className="mt-2 text-sm text-muted">The link shows “sign-up is closed”. People already in are not affected.</p>}
          </>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          {enrollment.status === 'disabled' && (
            <Button
              onClick={() =>
                setChange({
                  title: 'Turn on sign-up?',
                  description: 'This creates a public link. Anyone who has it can join until you close it or the limit is reached.',
                  confirmLabel: 'Turn on sign-up',
                  input: { action: 'open' },
                })
              }
            >
              Turn on sign-up
            </Button>
          )}
          {enrollment.status === 'open' && (
            <Button
              variant="secondary"
              onClick={() => setChange({ title: 'Close sign-up?', description: 'New people can’t join. Everyone already in keeps their access.', confirmLabel: 'Close sign-up', input: { action: 'close' } })}
            >
              Close sign-up
            </Button>
          )}
          {(enrollment.status === 'closed' || enrollment.status === 'full') && (
            <Button
              onClick={() => setChange({ title: 'Open sign-up again?', description: 'The same link starts working again.', confirmLabel: 'Open sign-up', input: { action: 'open' } })}
              disabled={enrollment.remaining === 0}
            >
              Open sign-up again
            </Button>
          )}
          {enrollment.status !== 'disabled' && (
            <>
              <Button
                variant="secondary"
                onClick={() =>
                  setChange({
                    title: 'Replace the link?',
                    description: 'The current link stops working at once and you get a new one to share. Nobody already in is affected.',
                    confirmLabel: 'Replace link',
                    input: { action: 'rotate' },
                  })
                }
              >
                Replace link
              </Button>
              <Button
                variant="ghost"
                className="text-danger hover:text-danger"
                onClick={() =>
                  setChange({
                    title: 'Switch sign-up off?',
                    description: 'The link stops working. Turning sign-up on again creates a new link.',
                    confirmLabel: 'Switch off',
                    input: { action: 'disable' },
                  })
                }
              >
                Switch off
              </Button>
            </>
          )}
        </div>

        <SettingsForm
          key={enrollment.version}
          enrollment={enrollment}
          onSave={(input) =>
            setChange({ title: 'Save sign-up settings?', description: 'The limit and the words on the public page.', confirmLabel: 'Save', input })
          }
        />
      </div>

      <OwnerPinDialog
        open={change !== null}
        onClose={() => setChange(null)}
        action="enrollment.configure"
        title={change?.title ?? ''}
        {...(change ? { description: change.description } : {})}
        confirmLabel={change?.confirmLabel ?? 'Save'}
        onProven={async (proof) => {
          if (!change || !me) return
          try {
            const next = await enrollmentApi.update(me.id, proof, { expectedVersion: enrollment.version, ...change.input })
            queryClient.setQueryData(keys.enrollment, next)
            toast.success('Saved')
          } catch (error) {
            // Someone else changed it first: show the latest so the next try starts from it.
            void queryClient.invalidateQueries({ queryKey: keys.enrollment })
            throw error
          }
        }}
      />
    </section>
  )
}
