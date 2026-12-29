import type { ResourceKind } from '@shared/resource-url'
import { ClipboardList, CirclePlay, Code, FileText, Folder, Globe, Users, type LucideIcon } from 'lucide-react'

/** Everything here is chosen from the text of the address. Nothing is fetched to find out what a link is. */
export const KINDS: Record<ResourceKind, { icon: LucideIcon; label: string }> = {
  website: { icon: Globe, label: 'Website' },
  document: { icon: FileText, label: 'Document' },
  folder: { icon: Folder, label: 'Folder' },
  community: { icon: Users, label: 'Community' },
  video: { icon: CirclePlay, label: 'Video' },
  code: { icon: Code, label: 'Code' },
  form: { icon: ClipboardList, label: 'Form' },
}

export function kindLabel(kind: ResourceKind): string {
  return KINDS[kind].label
}
