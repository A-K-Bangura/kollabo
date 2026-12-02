import { PHONE_HELP } from '@shared/phone'
import type { StartVerificationResponse, WhatsappStatusDto } from '@shared/types'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { MessageCircle } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { InlineAlert } from '@/components/ui/feedback'
import { TextField } from '@/components/ui/fields'
import { useProjectKeys, useProjectScope } from '@/features/scope/useScope'
import { useReportError } from '@/features/session/hooks'
import { whatsappApi } from '@/lib/api'
import { useWhatsappQuery } from './hooks'

const UNAVAILABLE: Record<NonNullable<WhatsappStatusDto['unavailableReason']>, string> = {
  off: 'WhatsApp messages aren’t switched on for this service yet, so a number can’t be checked right now.',
  dry_run: 'WhatsApp messages are in test mode here, so a number can’t be checked right now.',
  misconfigured: 'WhatsApp messages aren’t fully set up for this service yet, so a number can’t be checked right now.',
  paused: 'WhatsApp messages are paused by an administrator right now, so a number can’t be checked.',
}

/** What the person is told after a code was requested. "Sent" is a provider acceptance, not a delivery. */
function deliveryNote(verification: StartVerificationResponse): string {
  if (verification.delivery === 'queued') return `We’re having trouble reaching WhatsApp. We’ll keep trying to send the code to ${verification.maskedTo}.`
  return `We sent a 6-digit code to ${verification.maskedTo} on WhatsApp.`
}

/**
 * This person's own WhatsApp number, for task messages. It proves they can read messages on that
 * number (a code), asks for their explicit agreement, and shows only a masked number afterwards.
 * Choosing a name in Collabo isn't a login, so changing or removing a number always needs a code
 * sent to the number already on file; switching messages off never needs one.
 */
export function WhatsappSection() {
  const scope = useProjectScope()
  const keys = useProjectKeys()
  const queryClient = useQueryClient()
  const report = useReportError()
  const query = useWhatsappQuery()
  const me = scope.me
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [consent, setConsent] = useState(false)
  const [sent, setSent] = useState<StartVerificationResponse | null>(null)

  const status = query.data
  const store = (next: WhatsappStatusDto) => queryClient.setQueryData([...keys.whatsapp, me!.id], next)
  const reload = () => queryClient.invalidateQueries({ queryKey: keys.whatsapp })

  const start = useMutation({
    mutationFn: () => whatsappApi.start(me!.id, phone),
    onSuccess: async (verification) => {
      setSent(verification)
      if (verification.delivery === 'failed') toast.error('We couldn’t send a code to that number. Check it and try again.')
      await reload()
    },
    onError: report,
  })
  const verify = useMutation({
    mutationFn: () => whatsappApi.verify(me!.id, code, consent),
    onSuccess: async (next) => {
      store(next)
      setCode('')
      setConsent(false)
      setSent(null)
      setPhone('')
      if (next.state === 'active') toast.success('WhatsApp messages are on')
      await reload()
    },
    onError: report,
  })
  const resend = useMutation({
    mutationFn: () => whatsappApi.resend(me!.id),
    onSuccess: async (verification) => {
      setSent(verification)
      toast.success('A new code is on its way')
      await reload()
    },
    onError: report,
  })
  const removal = useMutation({
    mutationFn: () => whatsappApi.startRemoval(me!.id),
    onSuccess: async (verification) => {
      setSent(verification)
      await reload()
    },
    onError: report,
  })
  const optOut = useMutation({
    mutationFn: () => whatsappApi.optOut(me!.id),
    onSuccess: (next) => {
      store(next)
      toast.success('Messages are off')
    },
    onError: report,
  })

  return (
    <section aria-labelledby="whatsapp-heading" className="mb-8">
      <h2 id="whatsapp-heading" className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-muted">
        WhatsApp reminders
      </h2>
      <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
        {!me ? (
          <p className="text-sm text-muted">Choose who you are first, then you can switch WhatsApp messages on for yourself.</p>
        ) : !status ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : (
          renderBody(status)
        )}
      </div>
    </section>
  )

  /** A plain function (not a component) on purpose: a component defined here would be a new one on every keystroke and the fields would lose focus. */
  function renderBody(s: WhatsappStatusDto) {
    const pending = s.pending
    return (
      <>
        <p className="flex items-center gap-2 text-[15px]">
          <MessageCircle className="size-4 text-muted" aria-hidden />
          {s.state === 'none' && 'WhatsApp messages are off for you.'}
          {s.state === 'active' && (
            <span>
              Messages go to <strong className="font-semibold">{s.maskedPhone}</strong>.
            </span>
          )}
          {s.state === 'opted_out' && (
            <span>
              You turned messages off. Your number <strong className="font-semibold">{s.maskedPhone}</strong> is still saved.
            </span>
          )}
        </p>
        <p className="text-sm text-muted">
          Collabo can message you on WhatsApp when you’re assigned a task, the day before one is due, and the day after one is missed. It’s only for you, it never shows your number to the team, and you can stop at any time.
        </p>
        {s.projectPaused && <InlineAlert tone="warn">An administrator has paused messages for this Collabo.</InlineAlert>}

        {pending ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              verify.mutate()
            }}
          >
            <p className="text-sm">
              {sent ? deliveryNote(sent) : `We sent a 6-digit code to ${pending.maskedTo} on WhatsApp.`}
              {pending.purpose === 'authorise_change' && ' This one checks your current number; we’ll then check the new one.'}
              {pending.purpose === 'remove' && ' Entering it removes this number.'}
            </p>
            <TextField label="6-digit code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={(event) => setCode(event.target.value.replace(/[^0-9 ]/g, ''))} />
            {(pending.purpose === 'enroll' || pending.purpose === 'reenable') && (
              <label className="flex items-start gap-3 text-sm">
                <input type="checkbox" className="mt-1 size-5 shrink-0" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
                <span>{s.consent.text}</span>
              </label>
            )}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={verify.isPending} disabled={code.replace(/\s/g, '').length !== 6 || ((pending.purpose === 'enroll' || pending.purpose === 'reenable') && !consent)}>
                {pending.purpose === 'remove' ? 'Remove number' : pending.purpose === 'authorise_change' ? 'Continue' : 'Turn messages on'}
              </Button>
              <Button variant="secondary" onClick={() => resend.mutate()} loading={resend.isPending} disabled={pending.resendsLeft === 0}>
                Send a new code
              </Button>
            </div>
          </form>
        ) : !s.available ? (
          <InlineAlert tone="warn">{UNAVAILABLE[s.unavailableReason ?? 'off']}</InlineAlert>
        ) : s.state === 'none' ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              start.mutate()
            }}
          >
            <TextField label="Your WhatsApp number" type="tel" inputMode="tel" autoComplete="tel" placeholder="+23276123456" hint={PHONE_HELP} value={phone} onChange={(event) => setPhone(event.target.value)} />
            <Button type="submit" className="self-start" loading={start.isPending} disabled={phone.trim().length < 8}>
              Send me a code
            </Button>
          </form>
        ) : (
          <div className="flex flex-wrap gap-2">
            {s.state === 'active' && (
              <Button variant="secondary" onClick={() => optOut.mutate()} loading={optOut.isPending}>
                Turn messages off
              </Button>
            )}
            {s.state === 'opted_out' && (
              <form
                className="flex w-full flex-col gap-3"
                onSubmit={(event) => {
                  event.preventDefault()
                  start.mutate()
                }}
              >
                <TextField
                  label="Your number, to turn messages back on"
                  type="tel"
                  inputMode="tel"
                  placeholder="+23276123456"
                  hint="We send a code to the number we have saved. Enter that same number."
                  value={phone}
                  onChange={(event) => setPhone(event.target.value)}
                />
                <Button type="submit" className="self-start" loading={start.isPending} disabled={phone.trim().length < 8}>
                  Send me a code
                </Button>
              </form>
            )}
            <details className="w-full">
              <summary className="cursor-pointer text-sm font-medium text-muted">Change or remove my number</summary>
              <div className="mt-3 flex flex-col gap-3">
                <p className="text-sm text-muted">For your protection, we first send a code to the number we have now.</p>
                <TextField label="New number" type="tel" inputMode="tel" placeholder="+23276123456" hint={PHONE_HELP} value={phone} onChange={(event) => setPhone(event.target.value)} />
                <div className="flex flex-wrap gap-2">
                  <Button variant="secondary" onClick={() => start.mutate()} loading={start.isPending} disabled={phone.trim().length < 8}>
                    Change my number
                  </Button>
                  <Button variant="secondary" onClick={() => removal.mutate()} loading={removal.isPending}>
                    Remove my number
                  </Button>
                </div>
              </div>
            </details>
          </div>
        )}
      </>
    )
  }
}
