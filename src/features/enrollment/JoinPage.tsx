import type { EnrollResponse } from '@shared/types'
import { personNameSchema } from '@shared/schemas'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Button } from '@/components/ui/Button'
import { buttonStyles } from '@/components/ui/buttonStyles'
import { FullScreenLoading, InlineAlert } from '@/components/ui/feedback'
import { TextField } from '@/components/ui/fields'
import { LogoMark } from '@/components/ui/Logo'
import { CredentialReveal } from '@/features/managed/CredentialReveal'
import { useSessionState } from '@/features/session/sessionState'
import { ApiClientError, enrollApi } from '@/lib/api'
import { queryKeys } from '@/lib/queryKeys'
import { clearAttempt, readAttempt, saveAttempt, startAttempt, type StoredAttempt } from './attempt'

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto grid min-h-dvh w-full max-w-md content-center px-6 py-10">
      <div className="mb-8 flex flex-col items-center text-center">
        <LogoMark className="mb-3 size-10" />
        <p className="text-sm font-semibold uppercase tracking-[0.28em] text-muted">Collabo</p>
      </div>
      {children}
    </main>
  )
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div role="status" className="rounded-2xl border border-line bg-surface p-6 text-center">
      <h1 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h1>
      <p className="mt-2 text-[15px] text-muted">{body}</p>
      <Link to="/" className={buttonStyles('secondary', 'md', 'mt-5')}>
        Already joined? Enter your code
      </Link>
    </div>
  )
}

/** Managed: the person is in, and this is the one time their personal access code is shown. */
function SavedYourCode({ result, onContinue }: { result: EnrollResponse; onContinue: () => void }) {
  const [saved, setSaved] = useState(false)
  if (result.credential) {
    return (
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">You’re in, {result.member.name}!</h1>
        <p className="mt-1 text-[15px] text-muted [overflow-wrap:anywhere]">{result.project.name}</p>
        <p className="mt-5 text-xs font-semibold uppercase tracking-[0.14em] text-muted">Your personal access code</p>
        <div className="mt-2">
          <CredentialReveal
            codes={[{ name: result.member.name, code: result.credential.code }]}
            intro="You’re signed in on this device. Use this code to get back in from another phone, or if you’re ever signed out."
          />
        </div>
        <label className="mt-5 flex cursor-pointer items-start gap-3 rounded-xl border border-line p-3 text-[15px]">
          <input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} className="mt-1 size-5 shrink-0" />
          <span>I’ve saved my access code somewhere safe.</span>
        </label>
        <Button size="lg" className="mt-4 w-full" disabled={!saved} onClick={onContinue}>
          Continue
        </Button>
      </div>
    )
  }
  return (
    <div>
      <h1 className="text-2xl font-semibold tracking-tight">You’re in, {result.member.name}!</h1>
      <InlineAlert tone="warn">
        Your access code can’t be shown again. You’re signed in on this device. If you need to get in from another one, ask the organiser to issue you a new code.
      </InlineAlert>
      <Button size="lg" className="mt-5 w-full" onClick={onContinue}>
        Continue
      </Button>
    </div>
  )
}

/**
 * The public sign-up page: `/join/<token>`. Anyone holding the link sees what the owner chose to show, and can join.
 * It is built for bad connections: the sign-up is remembered on this device, and a reload or a retry picks the same
 * one up, so being cut off half way never leaves anyone unsure whether they are in, or in twice.
 */
export function JoinPage() {
  const { token = '' } = useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { selectMember } = useSessionState()
  const info = useQuery({
    queryKey: ['enroll', token],
    queryFn: () => enrollApi.info(token),
    retry: false,
    refetchOnWindowFocus: false,
  })

  const attempt = useRef<StoredAttempt | null>(readAttempt(token))
  const [name, setName] = useState(attempt.current?.name ?? '')
  const [agree, setAgree] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [joined, setJoined] = useState<EnrollResponse | null>(null)

  const finish = () => {
    clearAttempt(token)
    // On to the optional WhatsApp step, which passes straight through when it is not useful.
    void navigate('/welcome', { replace: true })
  }

  const submit = async (displayName: string) => {
    // The same sign-up is used for every retry; a new one is only made when there is none.
    attempt.current ??= startAttempt(token, displayName)
    attempt.current = { ...attempt.current, name: displayName, sent: true }
    saveAttempt(token, attempt.current)
    setBusy(true)
    setMessage(null)
    try {
      const result = await enrollApi.join(token, {
        attemptId: attempt.current.attemptId,
        attemptSecret: attempt.current.attemptSecret,
        displayName,
        ...(agree ? { acceptGuidelines: true } : {}),
      })
      queryClient.clear()
      queryClient.setQueryData(queryKeys.project, result.project)
      if (result.project.mode === 'managed') {
        setJoined(result)
        return
      }
      // Collaborative: signed in like the shared code would have, and acting as the new member.
      selectMember(result.project.id, result.member.id)
      finish()
    } catch (error) {
      if (error instanceof ApiClientError && error.code === 'NETWORK') {
        setMessage('Couldn’t reach Collabo. Your sign-up is saved on this device: tap “Try again” when you’re back online and you won’t be added twice.')
        return
      }
      if (error instanceof ApiClientError && error.code === 'ENROLLMENT_ATTEMPT_MISMATCH') {
        clearAttempt(token)
        attempt.current = null
        setMessage('We couldn’t finish your earlier sign-up. If you already joined, ask the organiser for a new access code. Otherwise, try again below.')
        return
      }
      // A refusal (name taken, link closed...) means nothing was created, so the next try is a fresh sign-up of its own.
      attempt.current = { ...attempt.current, sent: false }
      saveAttempt(token, attempt.current)
      setMessage(error instanceof Error ? error.message : 'Something went wrong. Please try again.')
      void info.refetch()
    } finally {
      setBusy(false)
    }
  }

  // A sign-up that was sent before this page was reloaded may or may not have gone through: ask again with the same
  // id, which is safe either way, instead of leaving the person guessing.
  const resumed = useRef(false)
  useEffect(() => {
    if (resumed.current) return
    resumed.current = true
    if (attempt.current?.sent && attempt.current.name) void submit(attempt.current.name)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    const parsed = personNameSchema.safeParse(name)
    if (!parsed.success) {
      setMessage(parsed.error.issues[0]?.message ?? 'Enter your name.')
      return
    }
    void submit(parsed.data)
  }

  if (joined) {
    return (
      <Frame>
        <SavedYourCode
          result={joined}
          onContinue={() => {
            if (attempt.current) {
              void enrollApi.confirm(token, { attemptId: attempt.current.attemptId, attemptSecret: attempt.current.attemptSecret }).catch(() => undefined)
            }
            finish()
          }}
        />
      </Frame>
    )
  }

  if (info.isPending) return <FullScreenLoading />
  if (info.isError) {
    return (
      <Frame>
        <InlineAlert>{info.error.message}</InlineAlert>
        <Button className="mt-4" variant="secondary" onClick={() => void info.refetch()}>
          Try again
        </Button>
      </Frame>
    )
  }

  const page = info.data
  // A sign-up already sent is being finished: say so instead of flashing a form.
  if (busy && attempt.current?.sent && page.status !== 'open') return <FullScreenLoading />

  if (page.status === 'unavailable') {
    return (
      <Frame>
        <Notice title="This link isn’t available" body="It may have been replaced, switched off, or mistyped. Ask the organiser for the current link." />
        {message && <div className="mt-4"><InlineAlert tone="warn">{message}</InlineAlert></div>}
      </Frame>
    )
  }
  if (page.status === 'closed') {
    return (
      <Frame>
        <Notice title={page.name ?? 'This Collabo'} body="Sign-up is closed." />
        {message && <div className="mt-4"><InlineAlert tone="warn">{message}</InlineAlert></div>}
      </Frame>
    )
  }
  if (page.status === 'full') {
    return (
      <Frame>
        <Notice title={page.name ?? 'This Collabo'} body="This Collabo is full: there are no places left." />
        {message && <div className="mt-4"><InlineAlert tone="warn">{message}</InlineAlert></div>}
      </Frame>
    )
  }

  return (
    <Frame>
      <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{page.name}</h1>
      {page.description && <p className="mt-2 whitespace-pre-line text-[15px] text-muted [overflow-wrap:anywhere]">{page.description}</p>}
      {page.remaining !== null && page.remaining !== undefined && (
        <p className="mt-3 inline-flex rounded-full bg-accent-soft px-3 py-1 text-sm font-medium text-accent">
          {page.remaining} {page.remaining === 1 ? 'place' : 'places'} left
        </p>
      )}

      <form onSubmit={onSubmit} noValidate className="mt-6 flex flex-col gap-4">
        <TextField
          label="Your name"
          placeholder="e.g. Fatmata Kamara"
          autoComplete="name"
          autoFocus
          value={name}
          onChange={(event) => {
            setName(event.target.value)
            setMessage(null)
          }}
          hint="This is the name others in the Collabo will see."
        />
        {page.guidelines && (
          <div className="rounded-2xl border border-line bg-surface p-4">
            <p className="text-sm font-semibold">Participation guidelines</p>
            <p className="mt-1 whitespace-pre-line text-[15px] text-muted [overflow-wrap:anywhere]">{page.guidelines}</p>
            <label className="mt-3 flex cursor-pointer items-start gap-3 text-[15px]">
              <input type="checkbox" checked={agree} onChange={(event) => setAgree(event.target.checked)} className="mt-1 size-5 shrink-0" />
              <span>I agree to these guidelines.</span>
            </label>
          </div>
        )}
        {page.mode === 'managed' && (
          <p className="rounded-xl bg-raised px-3 py-2.5 text-sm text-muted">
            You’ll get a personal access code on the next screen. Save it: it’s how you sign back in on another device.
          </p>
        )}
        {message && <InlineAlert tone={message.startsWith('Couldn’t reach') ? 'warn' : 'danger'}>{message}</InlineAlert>}
        <Button type="submit" size="lg" loading={busy} disabled={name.trim() === '' || (Boolean(page.guidelines) && !agree)}>
          {attempt.current?.sent && message?.startsWith('Couldn’t reach') ? 'Try again' : 'Join'}
        </Button>
        <p className="text-center text-sm text-muted">
          Already joined? <Link to="/" className="font-medium text-accent underline-offset-2 hover:underline">Enter your code</Link>
        </p>
      </form>
    </Frame>
  )
}
