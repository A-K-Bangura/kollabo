import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/Button'
import { PromptDialog } from '@/components/ui/Dialog'
import { copyToClipboard } from '@/lib/clipboard'

export interface RevealedCode {
  /** Whose it is. */
  name: string
  code: string
}

function CopyCode({ item, single }: { item: RevealedCode; single: boolean }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    if (await copyToClipboard(item.code)) {
      setCopied(true)
      toast.success(single ? 'Code copied' : `${item.name}’s code copied`)
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error('Couldn’t copy automatically. Select the code and copy it by hand.')
    }
  }
  return (
    <li className="rounded-2xl border border-line bg-surface p-3">
      {!single && <p className="mb-1 truncate text-sm font-medium [overflow-wrap:anywhere]">{item.name}</p>}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        {/* Whole groups only: a code that breaks in the middle of a group is hard to read out or copy by hand. */}
        <p
          data-testid="personal-code"
          className="min-w-0 flex-1 select-all rounded-xl bg-raised px-3 py-2.5 text-center font-mono text-lg font-semibold tracking-[0.06em]"
        >
          {item.code.split('-').map((group, index, groups) => (
            <span key={index} className="whitespace-nowrap">
              {index < groups.length - 1 ? `${group}-` : group}
            </span>
          ))}
        </p>
        <Button variant="secondary" size="sm" onClick={() => void copy()} aria-label={`Copy ${single ? 'code' : `${item.name}’s code`}`}>
          {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </li>
  )
}

/**
 * Personal access codes, shown once. A code signs someone in AS that member, on any device, so it is treated like a
 * password: private to its owner, and never recoverable (only a scrambled version is kept), so the way to "get it
 * back" is for the organiser to issue a new one.
 */
export function CredentialReveal({ codes, intro }: { codes: RevealedCode[]; intro?: string }) {
  const single = codes.length === 1
  const copyAll = async () => {
    const text = codes.map((item) => `${item.name}: ${item.code}`).join('\n')
    if (await copyToClipboard(text)) toast.success('All codes copied')
    else toast.error('Couldn’t copy automatically. Select the codes and copy them by hand.')
  }
  return (
    <div className="flex flex-col gap-3 text-left">
      {intro && <p className="text-[15px]">{intro}</p>}
      <ul className="flex flex-col gap-2">
        {codes.map((item) => (
          <CopyCode key={item.code} item={item} single={single} />
        ))}
      </ul>
      {!single && (
        <Button variant="ghost" size="sm" className="self-start" onClick={() => void copyAll()}>
          <Copy className="size-4" aria-hidden />
          Copy all
        </Button>
      )}
      <p className="rounded-xl bg-warn-soft px-3 py-2.5 text-sm text-warn">
        {single
          ? 'Whoever has this code can sign in as this person. Keep it private.'
          : 'Each code signs someone in as that person. Give each one only to the person it is for, privately.'}{' '}
        It can’t be shown again: we only keep a scrambled version. If it’s lost, the organiser can issue a new one.
      </p>
    </div>
  )
}

/** A dialog that shows codes once and closes only when the person says they have them. */
export function CredentialDialog({
  open,
  onClose,
  title,
  intro,
  codes,
}: {
  open: boolean
  onClose: () => void
  title: string
  intro?: string
  codes: RevealedCode[]
}) {
  return (
    <PromptDialog open={open} onClose={onClose} title={title} confirmLabel="I’ve saved it" cancelLabel={null} onConfirm={onClose} wide>
      <CredentialReveal codes={codes} {...(intro ? { intro } : {})} />
    </PromptDialog>
  )
}
