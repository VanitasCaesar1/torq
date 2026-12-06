import { TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AlertTarget, AlertTargetKind, CreateAlertTargetRequest, TargetSeverity } from 'torq-protocol'
import { CommandChip } from '@/components/command-chip'
import { CopyField } from '@/components/copy-field'
import { Icon } from '@/components/icon'
import { ActionLayer } from '@/components/release-actions/layer'
import { Checkbox } from '@/components/ui/checkbox'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import {
  MAX_TARGET_NAME,
  cleanName,
  isHttpsLink,
  parseAddresses,
  sameSends,
  useTargetWrites,
} from '@/lib/notifications'
import { useIsPhone } from '@/lib/platform'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'
import { motion } from '@/motion.generated'

const KINDS: readonly AlertTargetKind[] = ['slack', 'discord', 'webhook', 'email']

export interface TargetLayerProps {
  open: boolean
  /** Cancel, Done, the close button, Escape and a click outside. Focus goes back to the opener. */
  onClose: () => void
  /** A request answered: the layer leaves, then `toast` shows as its exit ends. */
  onDone: (toast: () => void) => void
  onCloseAutoFocus: (event: Event) => void
}

/** A short code chip inside a sentence. */
const Code = ({ children }: { children: ReactNode }) => (
  <code className="mono rounded-4 bg-muted px-[5px] py-px text-[0.86em] text-foreground">{children}</code>
)

type Sends = Record<TargetSeverity, boolean>

const toSeverities = (sends: Sends): TargetSeverity[] => (['alert', 'report'] as const).filter((s) => sends[s])
const fromSeverities = (list: readonly TargetSeverity[]): Sends => ({
  alert: list.includes('alert'),
  report: list.includes('report'),
})

/** The "Sends" group: two checkboxes, "Alerts" and "Feedback reports". The error reads "Choose at least one." */
function SendsPicker({
  id,
  value,
  error,
  disabled,
  onChange,
}: {
  id: string
  value: Sends
  error: string | null
  disabled: boolean
  onChange: (next: Sends) => void
}) {
  return (
    <div role="group" aria-labelledby={`${id}-label`} aria-describedby={error ? `${id}-error` : undefined}>
      <p id={`${id}-label`} className="t-label mb-1.5">
        {copy.notifications.form.sends}
      </p>
      <div className="flex flex-col gap-2">
        {(['alert', 'report'] as const).map((kind) => (
          <label key={kind} className="t-cell flex w-fit items-center gap-2 coarse:min-h-11">
            <Checkbox
              checked={value[kind]}
              disabled={disabled}
              aria-invalid={error ? true : undefined}
              data-sends={kind}
              onCheckedChange={(next) => onChange({ ...value, [kind]: next === true })}
            />
            {copy.notifications.sends[kind]}
          </label>
        ))}
      </div>
      {error ? (
        <p id={`${id}-error`} className="mt-1.5 flex items-center gap-1.5 text-[12px] leading-4 text-crit-text">
          <span className="text-crit-icon">
            <Icon icon={TriangleAlert} size={12} />
          </span>
          {error}
        </p>
      ) : null}
    </div>
  )
}

/**
 * Add a target. One dialog with two states. First the form: a kind, a name, the link or the addresses, and what it
 * sends. For a webhook the server answers with a signing secret, which the same dialog then shows ("Target added"). It
 * is shown once: Escape, a click outside and a drag do nothing then, and the one button is `Done`. The secret lives only
 * in this component's state, which the page drops once the dialog has left. A link or an address is never read back.
 */
export function AddTargetDialog(props: TargetLayerProps) {
  const writes = useTargetWrites()
  const phone = useIsPhone()
  const words = copy.notifications.form
  const [kind, setKind] = useState<AlertTargetKind>('slack')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [addresses, setAddresses] = useState('')
  const [sends, setSends] = useState<Sends>({ alert: true, report: false })
  const [errors, setErrors] = useState<{ name?: string; url?: string; addresses?: string; sends?: string }>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [created, setCreated] = useState<{ secret: string } | null>(null)
  // One request leaves per dialog. It is cleared only by a failure the member can retry.
  const sent = useRef(false)
  // The Done button ignores a tap for a moment after it appears, so a double click on `Add target` can't dismiss it.
  const armed = useRef(false)
  const form = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!created) return
    const timer = window.setTimeout(() => (armed.current = true), motion.tapGuard)
    return () => window.clearTimeout(timer)
  }, [created])

  const email = kind === 'email'
  const problem = {
    name: (value: string) =>
      cleanName(value) !== null
        ? undefined
        : value.trim() === ''
          ? words.nameRequired
          : words.nameTooLong(MAX_TARGET_NAME),
    url: (value: string) => (isHttpsLink(value) ? undefined : words.urlError),
    addresses: (value: string) => (parseAddresses(value) !== null ? undefined : words.addressesError),
    sends: (value: Sends) => (toSeverities(value).length > 0 ? undefined : words.sendsError),
  }
  const set = (key: keyof typeof errors, message: string | undefined) =>
    setErrors((old) => ({ ...old, [key]: message }))
  const edited = () => setFailure(null)

  const submit = async () => {
    if (sent.current || created) return
    const next = {
      name: problem.name(name),
      ...(email ? { addresses: problem.addresses(addresses) } : { url: problem.url(url) }),
      sends: problem.sends(sends),
    }
    setErrors(next)
    if (Object.values(next).some(Boolean)) {
      // Focus goes to the first field that is wrong.
      window.setTimeout(
        () => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus({ preventScroll: true }),
        0,
      )
      return
    }
    const clean = cleanName(name) as string
    const severities = toSeverities(sends)
    const request: CreateAlertTargetRequest = email
      ? { kind, name: clean, addresses: parseAddresses(addresses) as string[], severities }
      : { kind, name: clean, url: url.trim(), severities }
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const answer = await writes.create(request)
      if (answer.secret) {
        setCreated({ secret: answer.secret })
        setBusy(false)
      } else {
        props.onDone(() => toast.show(copy.toast.targetAdded))
      }
    } catch (error) {
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  if (created) {
    const parts = copy.notifications.added.line
    return (
      <ActionLayer
        open={props.open}
        onOpenChange={(open) => !open && props.onClose()}
        title={copy.notifications.added.title}
        kind="dialog"
        hold
        hideCancel
        busy={false}
        described={false}
        confirm={{
          label: copy.notifications.added.done,
          busyLabel: copy.notifications.added.done,
          onClick: () => armed.current && props.onClose(),
        }}
        onCloseAutoFocus={props.onCloseAutoFocus}
      >
        <CopyField
          value={created.secret}
          label={copy.notifications.added.field}
          copyLabel={copy.notifications.added.copy}
          slot="target-secret"
        />
        <p className="t-secondary mt-3">
          {parts.map((part, index) =>
            index % 2 === 1 ? <Code key={index}>{part}</Code> : <span key={index}>{part}</span>,
          )}
        </p>
      </ActionLayer>
    )
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      kind="dialog"
      focus={phone ? 'cancel' : 'first'}
      busy={busy}
      typed={name !== '' || url !== '' || addresses !== ''}
      failure={failure}
      described={false}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <div ref={form} className="flex flex-col gap-5">
        <ToggleGroup
          value={kind}
          onValueChange={(next) => {
            setKind(next as AlertTargetKind)
            edited()
          }}
          aria-label={words.kind}
          className="h-8 w-full coarse:h-11"
        >
          {KINDS.map((k) => (
            <ToggleGroupItem key={k} value={k} disabled={busy} className="h-7 flex-1 coarse:h-10 coarse:text-[13px]">
              {copy.notifications.kinds[k]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Field label={words.name} htmlFor="target-name" error={errors.name}>
          <Input
            id="target-name"
            value={name}
            readOnly={busy}
            aria-invalid={errors.name ? true : undefined}
            aria-describedby={errors.name ? 'target-name-error' : undefined}
            onChange={(event) => {
              setName(event.target.value)
              if (errors.name) set('name', problem.name(event.target.value))
              edited()
            }}
            onBlur={() => name !== '' && set('name', problem.name(name))}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        {email ? (
          <Field
            label={words.addresses}
            htmlFor="target-addresses"
            error={errors.addresses}
            help={
              <>
                <span className="block">{words.addressesHelp}</span>
                <span className="mt-1 block">
                  {words.emailNeedsKey} <CommandChip command="torq console email" />
                </span>
              </>
            }
          >
            <Input
              id="target-addresses"
              type="text"
              inputMode="email"
              value={addresses}
              readOnly={busy}
              aria-invalid={errors.addresses ? true : undefined}
              aria-describedby={[errors.addresses ? 'target-addresses-error' : null, 'target-addresses-help']
                .filter(Boolean)
                .join(' ')}
              onChange={(event) => {
                setAddresses(event.target.value)
                if (errors.addresses) set('addresses', problem.addresses(event.target.value))
                edited()
              }}
              onBlur={() => addresses !== '' && set('addresses', problem.addresses(addresses))}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        ) : (
          <Field label={words.url} htmlFor="target-url" error={errors.url}>
            <Input
              id="target-url"
              type="text"
              inputMode="url"
              value={url}
              readOnly={busy}
              aria-invalid={errors.url ? true : undefined}
              aria-describedby={errors.url ? 'target-url-error' : undefined}
              onChange={(event) => {
                setUrl(event.target.value)
                if (errors.url) set('url', problem.url(event.target.value))
                edited()
              }}
              onBlur={() => url !== '' && set('url', problem.url(url))}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        )}
        <SendsPicker
          id="target-sends"
          value={sends}
          error={errors.sends ?? null}
          disabled={busy}
          onChange={(next) => {
            setSends(next)
            // Both boxes off is a finished choice, so it says so at once.
            set('sends', problem.sends(next))
            edited()
          }}
        />
      </div>
    </ActionLayer>
  )
}

/**
 * Change what a target sends: the "Sends" checkboxes of the Add dialog, filled with what it sends now. `Save` stays
 * off until the choice changes. Nothing else about a target can be edited: to change its link or addresses, delete it
 * and add it again.
 */
export function SendsDialog({ target, ...props }: TargetLayerProps & { target: AlertTarget }) {
  const writes = useTargetWrites()
  const words = copy.notifications.change
  const [sends, setSends] = useState<Sends>(fromSeverities(target.severities))
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)
  const changed = !sameSends(toSeverities(sends), target.severities)

  const save = async () => {
    if (sent.current) return
    const severities = toSeverities(sends)
    if (severities.length === 0) return setError(copy.notifications.form.sendsError)
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await writes.patch(target.id, { severities })
      props.onDone(() => toast.show(copy.toast.targetUpdated))
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        writes.reload()
        toast.error(copy.notifications.gone)
        props.onClose()
        return
      }
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(cause)}`)
    }
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title(target.name)}
      kind="dialog"
      focus="first"
      busy={busy}
      failure={failure}
      described={false}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        disabled: !changed,
        onClick: () => void save(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <SendsPicker
        id="change-sends"
        value={sends}
        error={error}
        disabled={busy}
        onChange={(next) => {
          setSends(next)
          setFailure(null)
          setError(toSeverities(next).length > 0 ? null : copy.notifications.form.sendsError)
        }}
      />
    </ActionLayer>
  )
}
