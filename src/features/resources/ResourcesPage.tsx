import { PageHeader } from '@/components/layout/PageHeader'
import { useCurrentProject } from '@/features/session/context'
import { ResourcesView } from './ResourcesView'

export function ResourcesPage() {
  const project = useCurrentProject()
  return (
    <>
      <PageHeader title="Resources" subtitle={`Shared links for ${project.name}`} />
      <ResourcesView />
    </>
  )
}
