import type { ResourceKind } from '@shared/resource-url'
import { cn } from '@/lib/cn'
import { KINDS } from './kinds'

export function ResourceIcon({ kind, className }: { kind: ResourceKind; className?: string }) {
  const Icon = KINDS[kind].icon
  return (
    <span
      aria-hidden
      className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent', className)}
    >
      <Icon className="size-5" />
    </span>
  )
}
