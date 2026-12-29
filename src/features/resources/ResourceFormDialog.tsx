import { LIMITS } from '@shared/constants'
import { resourceDescriptionSchema, resourceTitleSchema, resourceUrlSchema } from '@shared/schemas'
import type { ResourceDto } from '@shared/types'
import { useState } from 'react'
import { PromptDialog } from '@/components/ui/Dialog'
import { InlineAlert } from '@/components/ui/feedback'
import { TextAreaField, TextField } from '@/components/ui/fields'
import { useCreateResource, useUpdateResource } from './hooks'

interface Props {
  open: boolean
  /** The resource being edited, or null to add a new one. */
  resource: ResourceDto | null
  onClose: () => void
}

interface FieldErrors {
  title?: string
  url?: string
  description?: string
}

/** One dialog for adding and editing. The same rules the server applies run first, so mistakes are caught next to the field. */
export function ResourceFormDialog({ open, resource, onClose }: Props) {
  const create = useCreateResource()
  const update = useUpdateResource()
  const [title, setTitle] = useState(resource?.title ?? '')
  const [url, setUrl] = useState(resource?.url ?? '')
  const [description, setDescription] = useState(resource?.description ?? '')
  const [errors, setErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const busy = create.isPending || update.isPending
  const editing = resource !== null

  const clear = (field: keyof FieldErrors) => {
    setErrors((previous) => ({ ...previous, [field]: undefined }))
    setFormError(null)
  }

  const submit = () => {
    const parsedTitle = resourceTitleSchema.safeParse(title)
    const parsedUrl = resourceUrlSchema.safeParse(url)
    const parsedDescription = resourceDescriptionSchema.safeParse(description)
    if (!parsedTitle.success || !parsedUrl.success || !parsedDescription.success) {
      setErrors({
        title: parsedTitle.success ? undefined : parsedTitle.error.issues[0]?.message,
        url: parsedUrl.success ? undefined : parsedUrl.error.issues[0]?.message,
        description: parsedDescription.success ? undefined : parsedDescription.error.issues[0]?.message,
      } as FieldErrors)
      return
    }

    const input = { title: parsedTitle.data, url: parsedUrl.data, description: parsedDescription.data }
    const options = {
      onSuccess: onClose,
      onError: (failure: Error) => setFormError(failure.message),
    }
    if (resource) update.mutate({ resource, input }, options)
    else create.mutate(input, options)
  }

  return (
    <PromptDialog
      open={open}
      onClose={onClose}
      title={editing ? 'Edit resource' : 'Add a resource'}
      description="A link to something your team uses: a document, a folder, a group, a tool."
      confirmLabel={editing ? 'Save changes' : 'Add resource'}
      loading={busy}
      onConfirm={submit}
      wide
    >
      <TextField
        label="Title"
        autoFocus
        autoComplete="off"
        maxLength={LIMITS.resourceTitle + 20}
        placeholder="Team handbook"
        value={title}
        onChange={(event) => {
          setTitle(event.target.value)
          clear('title')
        }}
        error={errors.title}
      />
      <TextField
        label="Web address"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        inputMode="url"
        placeholder="https://"
        value={url}
        onChange={(event) => {
          setUrl(event.target.value)
          clear('url')
        }}
        error={errors.url}
        hint="Collabo only saves the link. Whoever opens it still needs access from the website that hosts it, so share the document or folder with your team there too."
      />
      <TextAreaField
        label="Description (optional)"
        rows={3}
        maxLength={LIMITS.resourceDescription + 50}
        placeholder="What it is, or when to use it"
        value={description}
        onChange={(event) => {
          setDescription(event.target.value)
          clear('description')
        }}
        error={errors.description}
      />
      {formError && <InlineAlert>{formError}</InlineAlert>}
    </PromptDialog>
  )
}
