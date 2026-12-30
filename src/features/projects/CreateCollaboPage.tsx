import { zodResolver } from '@hookform/resolvers/zod'
import { LIMITS } from '@shared/constants'
import { ownerSecretProblem } from '@shared/owner-secret'
import { personNameSchema, projectNameSchema } from '@shared/schemas'
import type { CreateProjectResponse } from '@shared/types'
import { ArrowLeft, Check, Copy, ShieldCheck, Users } from 'lucide-react'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { Link, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { z } from 'zod'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { TextAreaField, TextField } from '@/components/ui/fields'
import { parseNameList } from '@/features/team/names'
import { CredentialReveal } from '@/features/managed/CredentialReveal'
import { useCreateProject, useReportError } from '@/features/session/hooks'
import { copyToClipboard } from '@/lib/clipboard'

const formSchema = z
  .object({
  name: projectNameSchema,
  creatorName: personNameSchema,
  /** Protects owner-only actions. Typed twice because it can never be shown or recovered. */
  ownerSecret: z.string().superRefine((value, context) => {
    const problem = ownerSecretProblem(value)
    if (problem) context.addIssue({ code: 'custom', message: problem })
  }),
  ownerSecretConfirm: z.string(),
  /** Pasted or typed: one name per line, or separated by commas. */
  teammates: z.string().superRefine((text, context) => {
    const { names, tooLong } = parseNameList(text)
    if (tooLong.length > 0) {
      context.addIssue({
        code: 'custom',
        message: `“${tooLong[0]!.slice(0, 20)}…” is too long. Names can be ${LIMITS.personName} characters at most.`,
      })
    } else if (names.length > LIMITS.membersPerRequest) {
      context.addIssue({
        code: 'custom',
        message: `Add up to ${LIMITS.membersPerRequest} people here. You can add more from Team afterwards.`,
      })
    }
  }),
  })
  .refine((values) => values.ownerSecret === values.ownerSecretConfirm, {
    message: 'These two don’t match',
    path: ['ownerSecretConfirm'],
  })

type FormValues = z.infer<typeof formSchema>

type Mode = 'collaborative' | 'managed'

const MODES: { value: Mode; title: string; detail: string; icon: typeof Users }[] = [
  {
    value: 'collaborative',
    title: 'Collaborative',
    detail: 'One shared code for a team you trust. Everyone can add and change things.',
    icon: Users,
  },
  {
    value: 'managed',
    title: 'Managed',
    detail: 'For classes, programmes and events. Each person gets their own access code, and only you can create and change tasks.',
    icon: ShieldCheck,
  },
]

/** Collaborative stays the default. The choice is made once: a Collabo can't be converted later. */
function ModePicker({ value, onChange }: { value: Mode; onChange: (mode: Mode) => void }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">How will it be run?</legend>
      {MODES.map(({ value: option, title, detail, icon: Icon }) => (
        <label
          key={option}
          className={cn(
            'flex cursor-pointer items-start gap-3 rounded-2xl border p-3.5 transition',
            value === option ? 'border-accent bg-accent-soft' : 'border-line bg-surface hover:border-muted/50',
          )}
        >
          <input
            type="radio"
            name="mode"
            value={option}
            checked={value === option}
            onChange={() => onChange(option)}
            className="mt-1 size-4 shrink-0 accent-[var(--color-accent)]"
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 text-[15px] font-semibold">
              <Icon className="size-4" aria-hidden />
              {title}
            </span>
            <span className="mt-0.5 block text-sm text-muted">{detail}</span>
          </span>
        </label>
      ))}
      <p className="text-xs text-muted">This can’t be changed once the Collabo is created.</p>
    </fieldset>
  )
}

function CreatedView({ created, onEnter }: { created: CreateProjectResponse; onEnter: () => void }) {
  const [copied, setCopied] = useState(false)

  if (created.credentials) {
    const [mine, ...others] = created.credentials
    return (
      <div className="flex flex-col items-center text-center">
        <span className="mb-4 flex size-12 items-center justify-center rounded-full bg-success-soft text-success">
          <Check className="size-6" aria-hidden />
        </span>
        <h1 className="text-2xl font-semibold tracking-tight">Managed Collabo created!</h1>
        <p className="mt-1 max-w-full text-lg text-muted [overflow-wrap:anywhere]">{created.project.name}</p>

        <p className="mt-8 text-xs font-semibold uppercase tracking-[0.14em] text-muted">Your personal access code</p>
        <div className="mt-2 w-full">
          <CredentialReveal codes={[{ name: mine!.name, code: mine!.code }]} intro="This is how you get back in from another phone or browser." />
        </div>
        {others.length > 0 && (
          <details className="mt-6 w-full text-left">
            <summary className="cursor-pointer text-sm font-medium text-accent">Codes for the {others.length} {others.length === 1 ? 'person' : 'people'} you added</summary>
            <div className="mt-3">
              <CredentialReveal codes={others.map((other) => ({ name: other.name, code: other.code }))} />
            </div>
          </details>
        )}
        <p className="mt-6 rounded-xl bg-raised px-4 py-3 text-sm text-muted">
          There’s no shared code for a Managed Collabo. To add more people, use Team → Add: each gets their own. You’re the owner: the PIN or
          passphrase you chose protects adding people, handing the Collabo over and resetting codes. We can’t show it again.
        </p>
        <Button size="lg" className="mt-8 w-full" onClick={onEnter}>
          I’ve saved my code: enter Collabo
        </Button>
      </div>
    )
  }

  const copy = async () => {
    if (created.accessCode && (await copyToClipboard(created.accessCode))) {
      setCopied(true)
      toast.success('Code copied')
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error('Couldn’t copy automatically. Select the code and copy it by hand.')
    }
  }

  return (
    <div className="flex flex-col items-center text-center">
      <span className="mb-4 flex size-12 items-center justify-center rounded-full bg-success-soft text-success">
        <Check className="size-6" aria-hidden />
      </span>
      <h1 className="text-2xl font-semibold tracking-tight">Project created!</h1>
      <p className="mt-1 max-w-full text-lg text-muted [overflow-wrap:anywhere]">{created.project.name}</p>

      <p className="mt-8 text-xs font-semibold uppercase tracking-[0.14em] text-muted">Your Collabo code</p>
      <p
        data-testid="access-code"
        className="mt-2 w-full select-all rounded-2xl border border-line bg-surface px-4 py-5 font-mono text-2xl font-semibold tracking-[0.12em]"
      >
        {created.accessCode}
      </p>
      <p className="mt-3 text-[15px]">Anyone with this code can access and modify this Collabo.</p>
      <p className="mt-1 text-[15px] font-semibold">Only share with men you trust.</p>
      <p className="mt-2 text-sm text-muted">
        Save it now. We keep only a scrambled version, so it can’t be shown again later. If it’s ever
        lost or shared by mistake, generate a new one from Team.
      </p>
      <p className="mt-4 rounded-xl bg-raised px-4 py-3 text-sm text-muted">
        You’re this Collabo’s owner. The PIN or passphrase you just chose protects handing the Collabo
        to someone else. We can’t show it again, and only a platform administrator can reset it.
      </p>

      <div className="mt-8 flex w-full flex-col gap-2 sm:flex-row">
        <Button variant="secondary" size="lg" className="flex-1" onClick={() => void copy()}>
          {copied ? <Check className="size-5" aria-hidden /> : <Copy className="size-5" aria-hidden />}
          {copied ? 'Copied' : 'Copy Code'}
        </Button>
        <Button size="lg" className="flex-1" onClick={onEnter}>
          Enter Collabo
        </Button>
      </div>
    </div>
  )
}

/** Name, your name, optionally teammates. That is the whole flow. */
export function CreateCollaboPage() {
  const navigate = useNavigate()
  const create = useCreateProject()
  const report = useReportError()
  const [created, setCreated] = useState<CreateProjectResponse | null>(null)
  const [mode, setMode] = useState<Mode>('collaborative')

  const { register, handleSubmit, formState } = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { name: '', creatorName: '', teammates: '', ownerSecret: '', ownerSecretConfirm: '' },
  })

  const onSubmit = handleSubmit((values) => {
    create.mutate(
      {
        name: values.name,
        creatorName: values.creatorName,
        memberNames: parseNameList(values.teammates).names,
        ownerSecret: values.ownerSecret,
        mode,
      },
      { onSuccess: setCreated, onError: report },
    )
  })

  return (
    <main className="mx-auto min-h-dvh w-full max-w-md px-6 py-8">
      {created ? (
        <div className="pt-10">
          <CreatedView created={created} onEnter={() => void navigate('/welcome')} />
        </div>
      ) : (
        <>
          <Link
            to="/"
            className="-ml-2 mb-6 inline-flex h-10 items-center gap-1.5 rounded-lg px-2 text-[15px] text-muted hover:bg-raised hover:text-ink"
          >
            <ArrowLeft className="size-4" aria-hidden />
            Back
          </Link>
          <h1 className="text-2xl font-semibold tracking-tight">Create a Collabo</h1>
          <p className="mt-1 text-[15px] text-muted">One shared place for what needs doing. Takes a minute.</p>

          <form onSubmit={onSubmit} noValidate className="mt-8 flex flex-col gap-5">
            <ModePicker value={mode} onChange={setMode} />
            <TextField
              label="Collabo name"
              placeholder="e.g. UniVybe Website"
              autoComplete="off"
              autoFocus
              error={formState.errors.name?.message}
              {...register('name')}
            />
            <TextField
              label="Your name"
              placeholder="e.g. Alhaji"
              autoComplete="given-name"
              error={formState.errors.creatorName?.message}
              {...register('creatorName')}
            />

            <div className="flex flex-col gap-5 rounded-2xl border border-line p-4">
              <p className="text-sm text-muted">
                You’ll be the <strong className="font-semibold text-ink">owner</strong>. Choose a PIN
                (8+ digits) or a passphrase (12+ characters). You’ll need it to hand the Collabo to
                someone else.
              </p>
              <TextField
                label="Owner PIN or passphrase"
                type="password"
                autoComplete="new-password"
                error={formState.errors.ownerSecret?.message}
                {...register('ownerSecret')}
              />
              <TextField
                label="Type it again"
                type="password"
                autoComplete="new-password"
                error={formState.errors.ownerSecretConfirm?.message}
                {...register('ownerSecretConfirm')}
              />
            </div>

            <TextAreaField
              label="Teammates (optional)"
              hint="One name per line, or separated by commas. Paste a whole list if you like. You can always add people later."
              rows={4}
              autoComplete="off"
              error={formState.errors.teammates?.message}
              {...register('teammates')}
            />

            <Button type="submit" size="lg" loading={create.isPending} className="mt-2">
              Create Collabo
            </Button>
          </form>
        </>
      )}
    </main>
  )
}
