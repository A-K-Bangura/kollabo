import { useEffect, useState } from 'react'
import { Navigate, useNavigate } from 'react-router'
import { Button } from '@/components/ui/Button'
import { FullScreenLoading } from '@/components/ui/feedback'
import { WhatsappSection } from '@/features/owner/WhatsappSection'
import { useWhatsappQuery } from '@/features/owner/hooks'
import { useCurrentMember, useCurrentProject } from '@/features/session/context'
import { hasSeenWhatsappStep, markWhatsappStepSeen, shouldOfferWhatsappStep } from './step'

/**
 * The step after joining: "Get your reminders on WhatsApp?". Optional, and never in the way:
 *  - it only appears when a number can really be checked (live sending is on) and this person has none yet;
 *  - it appears once per person per device, and "Skip for now" is always there;
 *  - when it is not useful it is not a screen at all: the person simply lands on Today.
 * The checking itself (a code sent to the number, an explicit agreement) is the same card that lives on Team.
 */
export function WhatsappStepPage() {
  const project = useCurrentProject()
  const member = useCurrentMember()
  const navigate = useNavigate()
  const status = useWhatsappQuery()
  // Decided once, from the first answer, so that finishing the check does not whisk the person away before they see it worked.
  const [decision, setDecision] = useState<'show' | 'skip' | null>(null)

  if (decision === null && (status.isError || status.data)) {
    // Derived from the first answer and then kept (React re-renders at once with the new value).
    const show = status.data !== undefined && shouldOfferWhatsappStep(status.data, hasSeenWhatsappStep(project.id, member.id))
    setDecision(show ? 'show' : 'skip')
  }
  // Showing it counts as seeing it: skipping, finishing and closing the tab all mean "do not raise this again here".
  useEffect(() => {
    if (decision === 'show') markWhatsappStepSeen(project.id, member.id)
  }, [decision, project.id, member.id])

  if (decision === null) return <FullScreenLoading />
  if (decision === 'skip') return <Navigate to="/today" replace />

  const done = status.data?.state === 'active'
  return (
    <main className="mx-auto min-h-dvh w-full max-w-md px-6 py-10">
      <p className="text-sm text-muted">Welcome, {member.name}</p>
      <h1 className="mt-1 text-2xl font-semibold tracking-tight">Get your reminders on WhatsApp?</h1>
      <p className="mt-2 text-[15px] text-muted">
        This is optional. If you add your number we’ll message you when a task is assigned to you. Nobody else sees it, nothing is sent until you
        confirm with a code, and you can change your mind any time in Team.
      </p>
      <div className="mt-6">
        <WhatsappSection />
      </div>
      <Button size="lg" variant={done ? 'primary' : 'secondary'} className="w-full" onClick={() => void navigate('/today', { replace: true })}>
        {done ? 'Continue' : 'Skip for now'}
      </Button>
    </main>
  )
}
