import { Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { DashToken } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import { useIsPhone } from '@/lib/platform'
import { MAX_LABEL, cleanLabel, tokenName, useTokenWrites } from '@/lib/tokens'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { motion } from '@/motion.generated'

type Kind = DashToken['kind']
type Role = NonNullable<DashToken['role']>

export interface TokenLayerProps {
  open: boolean
  /** Cancel, Done, the close button, Escape and a click outside. Focus goes back to the opener. */
  onClose: () => void
  /** A request answered: the layer leaves, then `toast` shows as its exit ends. */
  onDone: (toast: () => void) => void
  onCloseAutoFocus: (event: Event) => void
}

/** The sentence a failed request ends with: the server's own words, or the network's. */
const reason = (error: unknown): string =>
  error instanceof ApiError && error.code !== 'offline'
    ? copy.errors.serverSentence(error.message)
    : copy.errors.networkLine

/** A short code chip inside a sentence. */
const Code = ({ children }: { children: ReactNode }) => (
  <code className="mono rounded-4 bg-muted px-[5px] py-px text-[0.86em] text-foreground">{children}</code>
)

/** "Shown once. Paste it into `torq login`, …": the words and the code alternate, starting with words. */
function Line({ parts }: { parts: readonly string[] }) {
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? <Code key={index}>{part}</Code> : <span key={index}>{part}</span>,
      )}
    </>
  )
}

/** The role choice, in the rows of the Roll back dialog: a radio, the role in 500, and one line on what it can do. */
function RolePicker({ value, onChange, disabled }: { value: Role; onChange: (role: Role) => void; disabled: boolean }) {
  const words = copy.tokens.form
  return (
    <div role="group" aria-labelledby="token-role-label">
      <p id="token-role-label" className="t-label mb-1.5">
        {words.role}
      </p>
      <RadioGroup value={value} onValueChange={(next) => onChange(next as Role)} className="gap-2">
        {(['viewer', 'releaser'] as const).map((role) => (
          <label
            key={role}
            htmlFor={`token-role-${role}`}
            data-state={value === role ? 'checked' : 'unchecked'}
            className={cn(
              'flex min-h-14 cursor-default items-start gap-3 rounded-6 border px-3 py-2.5',
              value === role ? 'border-primary bg-selected' : 'border-border hover:bg-hover-raised',
            )}
          >
            <RadioGroupItem id={`token-role-${role}`} value={role} disabled={disabled} className="mt-0.5" />
            <span className="min-w-0 flex-1">
              <span className="t-body block font-medium">{words.roles[role].name}</span>
              <span className="t-secondary block">{words.roles[role].line}</span>
            </span>
          </label>
        ))}
      </RadioGroup>
    </div>
  )
}

/** The token in a read-only mono field with `Copy token`: a row from 640 px, stacked on a phone. */
function TokenField({ token }: { token: string }) {
  const phone = useIsPhone()
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const button = useRef<HTMLButtonElement | null>(null)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  // The form's field has just gone: focus goes to the one thing to do here.
  useEffect(() => button.current?.focus({ preventScroll: true }), [])
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(token)
    } catch {
      return toast.error(copy.errors.copyFailed)
    }
    setCopied(true)
    toast.show(copy.toast.copied)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), motion.copiedLife)
  }
  return (
    <div className={cn('flex gap-2', phone && 'flex-col')}>
      <Input
        readOnly
        value={token}
        aria-label={copy.tokens.created.field}
        onFocus={(event) => event.currentTarget.select()}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        data-slot="token-value"
        className="mono text-[13px] leading-5"
      />
      <Button ref={button} variant="secondary" size={phone ? 'lg' : 'default'} onClick={() => void onCopy()}>
        <Icon icon={copied ? Check : Copy} />
        {copy.tokens.created.copy}
      </Button>
    </div>
  )
}

/**
 * Create a personal token, or for an owner a service token. One dialog with two states. First the form: a label, and
 * for a service token a role. When the server answers, the same dialog says "Token created" and shows the token, which
 * it will not show again: Escape, a click outside and a drag do nothing then, and the one button is `Done`. The token
 * lives only in this component's state, which the page drops once the dialog has left.
 */
export function CreateTokenDialog({ kind, ...props }: TokenLayerProps & { kind: Kind }) {
  const writes = useTokenWrites()
  const phone = useIsPhone()
  const words = copy.tokens.form
  const [label, setLabel] = useState('')
  const [role, setRole] = useState<Role>('viewer')
  const [invalid, setInvalid] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [created, setCreated] = useState<{ token: string; name: string } | null>(null)
  // One request leaves per dialog. It is cleared only by a failure the member can retry.
  const sent = useRef(false)
  // The Done button ignores a tap for a moment after it appears, so a double click on `Create token` can't dismiss it.
  const armed = useRef(false)
  useEffect(() => {
    if (!created) return
    const timer = window.setTimeout(() => (armed.current = true), motion.tapGuard)
    return () => window.clearTimeout(timer)
  }, [created])
  const input = useRef<HTMLInputElement | null>(null)

  const problem = (value: string): string | null => {
    if (cleanLabel(value) !== null) return null
    const trimmed = value.trim()
    if (trimmed === '') return words.required
    if (trimmed.length > MAX_LABEL) return words.tooLong(MAX_LABEL)
    return words.oneLine
  }

  const submit = async () => {
    if (sent.current || created) return
    const clean = cleanLabel(label)
    if (clean === null) {
      setInvalid(problem(label))
      input.current?.focus({ preventScroll: true })
      return
    }
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      const answer = await writes.create(kind === 'svc' ? { kind, label: clean, role } : { kind, label: clean })
      setCreated({ token: answer.token, name: tokenName(answer.row) })
      setBusy(false)
    } catch (error) {
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  if (created) {
    return (
      <ActionLayer
        open={props.open}
        onOpenChange={(open) => !open && props.onClose()}
        title={copy.tokens.created.title}
        kind="dialog"
        hold
        hideCancel
        busy={false}
        described={false}
        confirm={{
          label: copy.tokens.created.done,
          busyLabel: copy.tokens.created.done,
          onClick: () => armed.current && props.onClose(),
        }}
        onCloseAutoFocus={props.onCloseAutoFocus}
      >
        <TokenField token={created.token} />
        <p className="t-secondary mt-3">
          <Line parts={copy.tokens.created.line[kind]} />
        </p>
      </ActionLayer>
    )
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title[kind]}
      kind="dialog"
      focus={phone ? 'cancel' : 'first'}
      busy={busy}
      typed={label !== ''}
      failure={failure}
      described={false}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: () => void submit(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <div className="flex flex-col gap-5">
        <Field label={words.label} htmlFor="token-label" help={words.help[kind]} error={invalid}>
          <Input
            ref={input}
            id="token-label"
            value={label}
            readOnly={busy}
            aria-invalid={invalid ? true : undefined}
            aria-describedby={[invalid ? 'token-label-error' : null, 'token-label-help'].filter(Boolean).join(' ')}
            onChange={(event) => {
              setLabel(event.target.value)
              setInvalid(null)
              setFailure(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void submit()
              }
            }}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        {kind === 'svc' ? (
          <RolePicker
            value={role}
            onChange={(next) => {
              setRole(next)
              setFailure(null)
            }}
            disabled={busy}
          />
        ) : null}
      </div>
    </ActionLayer>
  )
}

/**
 * Revoke a token: the label, its kind, and what happens. `Cancel` has the first focus. The server's answer decides: a
 * token that is already gone (404) is dropped from the list with a note, and any other failure can be tried again.
 */
export function RevokeTokenDialog({ token, ...props }: TokenLayerProps & { token: DashToken }) {
  const writes = useTokenWrites()
  const words = copy.tokens.revoke
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const sent = useRef(false)

  const revoke = async () => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await writes.revoke(token.id)
      props.onDone(() => toast.show(copy.toast.tokenRevoked))
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        writes.reload()
        toast.error(words.gone)
        props.onClose()
        return
      }
      sent.current = false
      setBusy(false)
      setFailure(`${words.failed} ${reason(error)}`)
    }
  }

  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[tokenName(token), copy.tokens.kindName[token.kind]]}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        variant: 'danger',
        onClick: () => void revoke(),
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.body}</Estimate>
    </ActionLayer>
  )
}
