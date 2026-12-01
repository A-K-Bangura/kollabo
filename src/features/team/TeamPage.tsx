import { LogOut } from 'lucide-react'
import { PageHeader } from '@/components/layout/PageHeader'
import { RefreshBar } from '@/components/layout/RefreshBar'
import { Button } from '@/components/ui/Button'
import { useCurrentProject } from '@/features/session/context'
import { NotificationSettingsSection } from '@/features/owner/NotificationSettingsSection'
import { OwnershipSection } from '@/features/owner/OwnershipSection'
import { WhatsappSection } from '@/features/owner/WhatsappSection'
import { useLeaveCollabo } from '@/features/session/hooks'
import { AccessSection } from './AccessSection'
import { useMemberLookup } from './hooks'
import { InstallSection } from './InstallSection'
import { MembersSection } from './MembersSection'

export function TeamPage() {
  const project = useCurrentProject()
  const { activeMembers } = useMemberLookup()
  const leave = useLeaveCollabo()

  return (
    <>
      <PageHeader
        title={project.name}
        subtitle={`${activeMembers.length} ${activeMembers.length === 1 ? 'person' : 'people'} in this Collabo`}
      >
        <RefreshBar label="Refresh team" />
      </PageHeader>

      <MembersSection />
      <OwnershipSection />
      <WhatsappSection />
      <NotificationSettingsSection />
      <AccessSection />
      <InstallSection />

      <section aria-label="Leave this Collabo" className="border-t border-line pt-6">
        <p className="mb-3 text-sm text-muted">
          Leaving removes this Collabo from this device. Your other Collabos stay available, and the code gets you back in.
        </p>
        <Button variant="secondary" onClick={() => leave.mutate(project.id)} loading={leave.isPending}>
          <LogOut className="size-4" aria-hidden />
          Leave this Collabo
        </Button>
      </section>
    </>
  )
}
