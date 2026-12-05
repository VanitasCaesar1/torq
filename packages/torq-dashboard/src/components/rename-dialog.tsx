import { useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { DashSettings, MeResponse } from 'torq-protocol'
import { ActionLayer } from '@/components/release-actions/layer'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { copy } from '@/copy'
import { api, keys } from '@/lib/api'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

/** The longest name the server takes, counted in characters as it counts them. */
export const MAX_NAME = 60

/** The name as the server will keep it, or the sentence that says why it can't. */
export function checkName(value: string): { name: string } | { problem: string } {
  const name = value.trim()
  if (name === '') return { problem: copy.settings.deployment.rename.required }
  if (Array.from(name).length > MAX_NAME) return { problem: copy.settings.deployment.rename.tooLong(MAX_NAME) }
  return { name }
}

/**
 * Rename the deployment (owner): `PATCH /v1/dash/settings` with the name alone. The page shows the new name when the
 * server has answered. A name that didn't change closes the dialog without a request.
 */
export function RenameDialog({
  current,
  open,
  onClose,
  onDone,
  onCloseAutoFocus,
}: {
  current: string
  open: boolean
  onClose: () => void
  onDone: (toast: () => void) => void
  onCloseAutoFocus: (event: Event) => void
}) {
  const client = useQueryClient()
  const words = copy.settings.deployment.rename
  const [value, setValue] = useState(current)
  const [invalid, setInvalid] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  const input = useRef<HTMLInputElement | null>(null)

  const submit = async () => {
    if (sent.current) return
    const checked = checkName(value)
    if ('problem' in checked) {
      setInvalid(checked.problem)
      input.current?.focus({ preventScroll: true })
      return
    }
    if (checked.name === current) return onClose()
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const settings = await api<DashSettings>('/v1/dash/settings', { method: 'PATCH', body: { name: checked.name } })
      client.setQueryData<MeResponse>(keys.me, (old) =>
        old ? { ...old, deployment: { ...old.deployment, name: settings.name } } : old,
      )
      void client.invalidateQueries({ queryKey: ['audit-log'] })
      onDone(() => toast.show(words.renamed(settings.name)))
    } catch (error) {
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  return (
    <ActionLayer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={words.title}
      kind="dialog"
      focus="first"
      busy={busy}
      typed={value !== current}
      failure={failure}
      described={false}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <Field label={words.label} htmlFor="deployment-name" help={words.help} error={invalid}>
        <Input
          ref={input}
          id="deployment-name"
          value={value}
          readOnly={busy}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={[invalid ? 'deployment-name-error' : null, 'deployment-name-help']
            .filter(Boolean)
            .join(' ')}
          onChange={(event) => {
            setValue(event.target.value)
            setInvalid(null)
            setFailure(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
          onFocus={(event) => event.currentTarget.select()}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
    </ActionLayer>
  )
}
