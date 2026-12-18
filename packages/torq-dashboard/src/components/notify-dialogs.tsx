import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { NotifyEnvironment } from 'torq-protocol'
import { CopyField } from '@/components/copy-field'
import { ActionLayer, Estimate } from '@/components/release-actions/layer'
import type { TokenLayerProps as LayerProps } from '@/components/token-dialogs'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { ApiError } from '@/lib/api'
import {
  CONFIRM_ABOVE,
  WEBHOOK_EVENTS,
  looksLikePublicKey,
  parseServiceAccount,
  useNotifyWrites,
  validWebhookUrl,
} from '@/lib/notify'
import { useIsPhone } from '@/lib/platform'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'
import { motion } from '@/motion.generated'

export type { LayerProps }

/**
 * What every dialog here does with a request: one leaves per dialog, a failure the member can retry clears the guard,
 * and a 404 (the thing is already gone) is the caller's to say, not an error.
 */
export function useAction() {
  const sent = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const run = async (task: () => Promise<void>, failed: string, onGone?: () => void): Promise<void> => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    setFailure(null)
    try {
      await task()
    } catch (error) {
      if (onGone && error instanceof ApiError && error.status === 404) {
        onGone()
        return
      }
      sent.current = false
      setBusy(false)
      setFailure(`${failed} ${reason(error)}`)
    }
  }
  /** For a form that stays mounted after it sends (Send another): the next request is a new one. */
  const reset = () => {
    sent.current = false
    setBusy(false)
    setFailure(null)
  }
  return { busy, failure, setFailure, run, reset }
}

/** A short code chip inside a sentence. */
const Code = ({ children }: { children: ReactNode }) => (
  <code className="mono rounded-4 bg-muted px-[5px] py-px text-[0.86em] text-foreground">{children}</code>
)

function Line({ parts }: { parts: readonly string[] }) {
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? <Code key={index}>{part}</Code> : <span key={index}>{part}</span>,
      )}
    </>
  )
}

// ---- Erase ---------------------------------------------------------------------------------------------------------

/**
 * Erase an install, or a user and every install signed in as them. It says what goes and that it can't be undone, and
 * `Cancel` has the first focus. A 404 means it is already gone.
 */
export function EraseDialog({
  appId,
  kind,
  id,
  ...props
}: LayerProps & { appId: string; kind: 'install' | 'user'; id: string }) {
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const words = notifyCopy.installs.erase
  const erase = () =>
    void action.run(
      async () => {
        await (kind === 'install' ? writes.eraseInstall(id) : writes.eraseUser(id))
        props.onDone(() => toast.show(words.done))
      },
      words.failed,
      () => {
        toast.error(words.gone)
        props.onClose()
      },
    )
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={kind === 'install' ? words.installTitle : words.userTitle}
      target={[id]}
      busy={action.busy}
      failure={action.failure}
      confirm={{
        label: action.failure ? copy.actions.tryAgain : kind === 'install' ? words.confirmInstall : words.confirmUser,
        busyLabel: words.busy,
        variant: 'danger',
        onClick: erase,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{kind === 'install' ? words.installBody : words.userBody}</Estimate>
    </ActionLayer>
  )
}

// ---- Credentials ---------------------------------------------------------------------------------------------------

/** The biggest key or service account file the box takes: far above a real one, so a wrong file is refused. */
const MAX_FILE_BYTES = 64 * 1024

/** A text box that a file can fill: the file's text is read in the browser and goes nowhere but this box. */
function FileText({
  id,
  label,
  help,
  choose,
  value,
  onChange,
  error,
  disabled,
  accept,
}: {
  id: string
  label: string
  help: string
  choose: string
  value: string
  onChange: (text: string) => void
  error: string | null
  disabled: boolean
  accept: string
}) {
  const picker = useRef<HTMLInputElement | null>(null)
  return (
    <Field label={label} htmlFor={id} help={help} error={error}>
      <Textarea
        id={id}
        value={value}
        rows={5}
        readOnly={disabled}
        aria-invalid={error ? true : undefined}
        aria-describedby={[error ? `${id}-error` : null, `${id}-help`].filter(Boolean).join(' ')}
        onChange={(event) => onChange(event.target.value)}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        className="mono text-[12px] leading-4"
      />
      <input
        ref={picker}
        type="file"
        accept={accept}
        hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (!file || file.size > MAX_FILE_BYTES) return
          void file.text().then(onChange)
        }}
      />
      <div>
        <Button variant="secondary" disabled={disabled} onClick={() => picker.current?.click()}>
          {choose}
        </Button>
      </div>
    </Field>
  )
}

/**
 * Add or replace a provider key. APNs takes the `.p8` text, its key id, the team id and the bundle id; FCM takes the
 * service account's JSON. The key is read in the browser and sent once: the console never keeps it. The answer is the
 * fingerprint, which the toast reads out. `replace` is the same form with another title.
 */
export function CredentialDialog({
  appId,
  provider,
  replace,
  environment: startEnvironment = 'all',
  ...props
}: LayerProps & { appId: string; provider: 'apns' | 'fcm'; replace: boolean; environment?: NotifyEnvironment }) {
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const phone = useIsPhone()
  const words = notifyCopy.settings.credentials
  const [keyText, setKeyText] = useState('')
  const [keyId, setKeyId] = useState('')
  const [teamId, setTeamId] = useState('')
  const [topic, setTopic] = useState('')
  const [environment, setEnvironment] = useState<NotifyEnvironment>(startEnvironment)
  const [problems, setProblems] = useState<Record<string, string>>({})

  const submit = () => {
    const found: Record<string, string> = {}
    let account: Record<string, unknown> | null = null
    if (provider === 'apns') {
      if (keyText.trim() === '') found.key = words.apns.fileError
      if (keyId.trim() === '') found.keyId = words.apns.keyIdError
      if (teamId.trim() === '') found.teamId = words.apns.teamIdError
      if (topic.trim() === '') found.topic = words.apns.topicError
    } else {
      account = parseServiceAccount(keyText)
      if (keyText.trim() === '') found.key = words.fcm.error
      else if (account === null) found.key = words.fcm.notObject
    }
    setProblems(found)
    const first = Object.keys(found)[0]
    if (first) {
      document.getElementById(`credential-${first}`)?.focus({ preventScroll: true })
      return
    }
    void action.run(async () => {
      const saved =
        provider === 'apns'
          ? await writes.putApns({
              keyP8: keyText,
              keyId: keyId.trim(),
              teamId: teamId.trim(),
              topic: topic.trim(),
              environment,
            })
          : await writes.putFcm(account as Record<string, unknown>)
      props.onDone(() => toast.show(words.saved(saved.fingerprint)))
    }, words[provider].failed)
  }

  const w = words[provider]
  const clear = (name: string) => {
    setProblems((now) => ({ ...now, [name]: '' }))
    action.setFailure(null)
  }
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={replace ? w.replace : w.title}
      kind="dialog"
      focus={phone ? 'cancel' : 'first'}
      busy={action.busy}
      typed={keyText !== ''}
      failure={action.failure}
      described={false}
      confirm={{ label: action.failure ? copy.actions.tryAgain : w.confirm, busyLabel: w.busy, onClick: submit }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <div className="flex flex-col gap-5">
        <FileText
          id="credential-key"
          label={w.file}
          help={w.fileHelp}
          choose={w.choose}
          value={keyText}
          onChange={(text) => {
            setKeyText(text)
            clear('key')
          }}
          error={problems.key || null}
          disabled={action.busy}
          accept={provider === 'apns' ? '.p8,.pem,text/plain' : '.json,application/json'}
        />
        {provider === 'apns' ? (
          <>
            <Field
              label={notifyCopy.settings.credentials.apns.keyId}
              htmlFor="credential-keyId"
              error={problems.keyId || null}
            >
              <Input
                id="credential-keyId"
                value={keyId}
                readOnly={action.busy}
                aria-invalid={problems.keyId ? true : undefined}
                aria-describedby={problems.keyId ? 'credential-keyId-error' : undefined}
                onChange={(event) => {
                  setKeyId(event.target.value)
                  clear('keyId')
                }}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                className="mono"
              />
            </Field>
            <Field label={words.apns.teamId} htmlFor="credential-teamId" error={problems.teamId || null}>
              <Input
                id="credential-teamId"
                value={teamId}
                readOnly={action.busy}
                aria-invalid={problems.teamId ? true : undefined}
                aria-describedby={problems.teamId ? 'credential-teamId-error' : undefined}
                onChange={(event) => {
                  setTeamId(event.target.value)
                  clear('teamId')
                }}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                className="mono"
              />
            </Field>
            <Field
              label={words.apns.topic}
              htmlFor="credential-topic"
              help={words.apns.topicHelp}
              error={problems.topic || null}
            >
              <Input
                id="credential-topic"
                value={topic}
                readOnly={action.busy}
                aria-invalid={problems.topic ? true : undefined}
                aria-describedby={[problems.topic ? 'credential-topic-error' : null, 'credential-topic-help']
                  .filter(Boolean)
                  .join(' ')}
                onChange={(event) => {
                  setTopic(event.target.value)
                  clear('topic')
                }}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                className="mono"
              />
            </Field>
            <Field label={words.apns.environment} htmlFor="credential-environment" help={words.apns.environmentHelp}>
              <NativeSelect
                id="credential-environment"
                value={environment}
                disabled={action.busy}
                aria-describedby="credential-environment-help"
                onChange={(event) => setEnvironment(event.target.value as NotifyEnvironment)}
              >
                {(['all', 'sandbox', 'production'] as const).map((name) => (
                  <option key={name} value={name}>
                    {words.environments[name]}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </>
        ) : null}
      </div>
    </ActionLayer>
  )
}

/** Remove a credential. It says which pushes stop. A 404 means it is already gone. */
export function RemoveCredentialDialog({
  appId,
  provider,
  name,
  ...props
}: LayerProps & { appId: string; provider: string; name: string }) {
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const words = notifyCopy.settings.credentials.removeDialog
  const remove = () =>
    void action.run(
      async () => {
        await writes.removeCredential(provider)
        props.onDone(() => toast.show(words.done))
      },
      words.failed,
      () => {
        toast.error(words.gone)
        props.onClose()
      },
    )
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[name]}
      busy={action.busy}
      failure={action.failure}
      confirm={{
        label: action.failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        variant: 'danger',
        onClick: remove,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.body(name)}</Estimate>
    </ActionLayer>
  )
}

// ---- User keys -----------------------------------------------------------------------------------------------------

/** Add the public half of a user-token key. A private key pasted by mistake is refused before it leaves the page. */
export function AddKeyDialog({ appId, ...props }: LayerProps & { appId: string }) {
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const phone = useIsPhone()
  const words = notifyCopy.settings.keys.addDialog
  const [pem, setPem] = useState('')
  const [invalid, setInvalid] = useState<string | null>(null)
  const submit = () => {
    if (!looksLikePublicKey(pem)) {
      setInvalid(words.error)
      document.getElementById('key-pem')?.focus({ preventScroll: true })
      return
    }
    void action.run(async () => {
      await writes.addKey(pem.trim())
      props.onDone(() => toast.show(words.done))
    }, words.failed)
  }
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      kind="dialog"
      focus={phone ? 'cancel' : 'first'}
      busy={action.busy}
      typed={pem !== ''}
      failure={action.failure}
      described={false}
      confirm={{
        label: action.failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: submit,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Field label={words.pem} htmlFor="key-pem" help={words.help} error={invalid}>
        <Textarea
          id="key-pem"
          value={pem}
          rows={6}
          readOnly={action.busy}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={[invalid ? 'key-pem-error' : null, 'key-pem-help'].filter(Boolean).join(' ')}
          onChange={(event) => {
            setPem(event.target.value)
            setInvalid(null)
            action.setFailure(null)
          }}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          className="mono text-[12px] leading-4"
        />
      </Field>
    </ActionLayer>
  )
}

/** Retire a key. It says that tokens signed with it stop working at once. */
export function RetireKeyDialog({ appId, kid, ...props }: LayerProps & { appId: string; kid: string }) {
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const words = notifyCopy.settings.keys.retireDialog
  const retire = () =>
    void action.run(
      async () => {
        await writes.retireKey(kid)
        props.onDone(() => toast.show(words.done))
      },
      words.failed,
      () => {
        toast.error(words.gone)
        props.onClose()
      },
    )
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[kid]}
      busy={action.busy}
      failure={action.failure}
      confirm={{
        label: action.failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        variant: 'danger',
        onClick: retire,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.body}</Estimate>
    </ActionLayer>
  )
}

// ---- Webhooks ------------------------------------------------------------------------------------------------------

/**
 * Add a webhook: its URL and the events it hears. When the server answers, the same dialog shows the signing secret,
 * which it will not show again: Escape, a click outside and a drag do nothing then, and the one button is `Done`. The
 * secret lives only in this component's state, which the page drops once the dialog has left.
 */
export function AddWebhookDialog({ appId, ...props }: LayerProps & { appId: string }) {
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const phone = useIsPhone()
  const words = notifyCopy.settings.webhooks.addDialog
  const [url, setUrl] = useState('')
  const [events, setEvents] = useState<string[]>([...WEBHOOK_EVENTS])
  const [problems, setProblems] = useState<{ url?: string; events?: string }>({})
  const [secret, setSecret] = useState<string | null>(null)
  const armed = useRef(false)
  useEffect(() => {
    if (secret === null) return
    const timer = window.setTimeout(() => (armed.current = true), motion.tapGuard)
    return () => window.clearTimeout(timer)
  }, [secret])

  const submit = () => {
    const found: { url?: string; events?: string } = {}
    if (!validWebhookUrl(url)) found.url = words.urlError
    if (events.length === 0) found.events = words.eventsError
    setProblems(found)
    if (found.url) return void document.getElementById('webhook-url')?.focus({ preventScroll: true })
    if (found.events) return
    void action.run(async () => {
      const made = await writes.addWebhook(url.trim(), events)
      setSecret(made.secret)
    }, words.failed)
  }

  if (secret !== null) {
    const added = notifyCopy.settings.webhooks.added
    return (
      <ActionLayer
        open={props.open}
        onOpenChange={(open) => !open && props.onClose()}
        title={added.title}
        kind="dialog"
        hold
        hideCancel
        busy={false}
        described={false}
        confirm={{
          label: added.done,
          busyLabel: added.done,
          onClick: () => armed.current && props.onClose(),
        }}
        onCloseAutoFocus={props.onCloseAutoFocus}
      >
        <CopyField value={secret} label={added.field} copyLabel={added.copy} />
        <p className="t-secondary mt-3">
          <Line parts={added.line} />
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
      busy={action.busy}
      typed={url !== ''}
      failure={action.failure}
      described={false}
      confirm={{
        label: action.failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        onClick: submit,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <div className="flex flex-col gap-5">
        <Field label={words.url} htmlFor="webhook-url" help={words.urlHelp} error={problems.url ?? null}>
          <Input
            id="webhook-url"
            type="url"
            inputMode="url"
            value={url}
            readOnly={action.busy}
            aria-invalid={problems.url ? true : undefined}
            aria-describedby={[problems.url ? 'webhook-url-error' : null, 'webhook-url-help'].filter(Boolean).join(' ')}
            onChange={(event) => {
              setUrl(event.target.value)
              setProblems((now) => ({ ...now, url: undefined }))
              action.setFailure(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                submit()
              }
            }}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            className="mono"
          />
        </Field>
        <fieldset
          className="flex min-w-0 flex-col gap-2"
          aria-describedby={problems.events ? 'webhook-events-error' : undefined}
        >
          <legend className="t-label mb-1.5 flex w-full items-center justify-between">
            <span>{words.events}</span>
            <button
              type="button"
              className="t-secondary text-link hover:underline"
              disabled={action.busy}
              onClick={() => {
                setEvents(events.length === WEBHOOK_EVENTS.length ? [] : [...WEBHOOK_EVENTS])
                setProblems((now) => ({ ...now, events: undefined }))
              }}
            >
              {words.all}
            </button>
          </legend>
          <div className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
            {WEBHOOK_EVENTS.map((event) => (
              <label key={event} className="t-cell flex min-h-8 cursor-default items-center gap-2 coarse:min-h-11">
                <Checkbox
                  checked={events.includes(event)}
                  disabled={action.busy}
                  onCheckedChange={(checked) => {
                    setEvents((now) => (checked ? [...now, event] : now.filter((e) => e !== event)))
                    setProblems((now) => ({ ...now, events: undefined }))
                  }}
                />
                <span className="mono-12 min-w-0 truncate">{event}</span>
              </label>
            ))}
          </div>
          {problems.events ? (
            <p id="webhook-events-error" role="alert" className="text-[12px] leading-4 text-crit-text">
              {problems.events}
            </p>
          ) : null}
        </fieldset>
      </div>
    </ActionLayer>
  )
}

/** Remove a webhook. A 404 means it is already gone. */
export function RemoveWebhookDialog({
  appId,
  id,
  host,
  ...props
}: LayerProps & { appId: string; id: string; host: string }) {
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const words = notifyCopy.settings.webhooks.removeDialog
  const remove = () =>
    void action.run(
      async () => {
        await writes.removeWebhook(id)
        props.onDone(() => toast.show(words.done))
      },
      words.failed,
      () => {
        toast.error(words.gone)
        props.onClose()
      },
    )
  return (
    <ActionLayer
      open={props.open}
      onOpenChange={(open) => !open && props.onClose()}
      title={words.title}
      target={[host]}
      busy={action.busy}
      failure={action.failure}
      confirm={{
        label: action.failure ? copy.actions.tryAgain : words.confirm,
        busyLabel: words.busy,
        variant: 'danger',
        onClick: remove,
      }}
      onCloseAutoFocus={props.onCloseAutoFocus}
    >
      <Estimate>{words.body}</Estimate>
    </ActionLayer>
  )
}

// ---- Send ----------------------------------------------------------------------------------------------------------

/**
 * Confirm a send. It says who gets it, and past 1,000 recipients it says that it is a lot and that a push can't be taken
 * back, and the button names the number. The page sends the request: this is only the question. `Cancel` has the first
 * focus.
 */
export function ConfirmSendDialog({
  workflow,
  recipients,
  installs,
  busy,
  failure,
  onConfirm,
  onClose,
  open,
  onCloseAutoFocus,
}: {
  workflow: string
  /** The number of recipients the member saw. */
  recipients: number
  /** Installs behind the audience; null for a list of recipients. */
  installs: number | null
  busy: boolean
  failure: string | null
  onConfirm: () => void
  onClose: () => void
  open: boolean
  onCloseAutoFocus: (event: Event) => void
}) {
  const words = notifyCopy.send.confirmDialog
  const over = recipients > CONFIRM_ABOVE
  return (
    <ActionLayer
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={over ? words.titleOver(recipients) : words.title}
      target={words.target(workflow)}
      size={over ? 'lg' : 'md'}
      busy={busy}
      failure={failure}
      confirm={{
        label: failure ? copy.actions.tryAgain : over ? words.sendOver(recipients) : words.send,
        busyLabel: words.busy,
        onClick: onConfirm,
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <Estimate footnote={over ? words.over : undefined}>
        {installs === null ? words.recipients(recipients) : words.audience(recipients, installs)}
      </Estimate>
    </ActionLayer>
  )
}
