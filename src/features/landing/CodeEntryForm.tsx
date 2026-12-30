import { useId, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/Button'
import { useEnterCode } from '@/features/session/hooks'
import { ANY_CODE_EXAMPLE, formatAnyCodeInput, normalizeAnyCode } from './codes'

/** Enter a project code to join a Collabo. Used on the front door and on the "Your Collabos" page. */
export function CodeEntryForm({ buttonLabel = 'Enter Collabo' }: { buttonLabel?: string }) {
  const enter = useEnterCode()
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  const [formatError, setFormatError] = useState<string | null>(null)
  const inputId = useId()
  const errorId = useId()

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const normalized = normalizeAnyCode(code)
    if (!normalized) {
      setFormatError(`Enter a code like ${ANY_CODE_EXAMPLE}`)
      return
    }
    setFormatError(null)
    enter.mutate(normalized, { onSuccess: () => void navigate('/today') })
  }

  const error = formatError ?? enter.error?.message ?? null

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <label htmlFor={inputId} className="sr-only">
        Project code or personal access code
      </label>
      <input
        id={inputId}
        value={code}
        onChange={(event) => {
          setCode(formatAnyCodeInput(event.target.value))
          setFormatError(null)
          if (enter.isError) enter.reset()
        }}
        placeholder="Enter project or access code"
        autoComplete="off"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className="h-14 w-full rounded-2xl border border-line bg-surface px-4 text-center font-mono text-lg tracking-[0.15em] transition placeholder:font-sans placeholder:tracking-normal hover:border-muted/50 aria-[invalid=true]:border-danger"
      />
      {error && (
        <p id={errorId} role="alert" className="text-center text-sm text-danger">
          {error}
        </p>
      )}
      <Button type="submit" size="lg" loading={enter.isPending} className="w-full">
        {buttonLabel}
      </Button>
    </form>
  )
}
