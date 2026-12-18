import { useQuery } from '@tanstack/react-query'
import { CircleCheck, Send } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { NotifyTriggerResponse } from 'torq-protocol'
import { Forbidden } from '@/components/forbidden'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { ConfirmSendDialog, useAction } from '@/components/notify-dialogs'
import { NotifyFrame, useNotifyApp, useNotifyRole } from '@/components/notify-frame'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { keys } from '@/lib/api'
import {
  type AudienceDraft,
  audienceOf,
  CONFIRM_ABOVE,
  emptyAudience,
  MAX_RECIPIENTS,
  notifyHref,
  parseData,
  parseRecipients,
  previewOf,
  type PreviewStep,
  type Rendered,
  useNotifyWorkflow,
  useNotifyWorkflows,
  useNotifyWrites,
  validBinaryRange,
} from '@/lib/notify'
import { keepFieldFocus } from '@/lib/forms'
import { useLayers } from '@/lib/layers'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

const words = notifyCopy.send

type Mode = 'recipients' | 'audience'
type Problems = { workflow?: string; recipients?: string; audience?: string; binary?: string; data?: string }
type Sent = { workflow: string; answer: NotifyTriggerResponse; audience: boolean }

/** A value that follows `value` after `ms`, so a typed audience asks the server once it has stopped changing. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), ms)
    return () => window.clearTimeout(timer)
  }, [value, ms])
  return settled
}

const plain = {
  autoCapitalize: 'off',
  autoCorrect: 'off',
  autoComplete: 'off',
  spellCheck: false,
} as const

/** A template field as the preview shows it: its text, or why the console can't show it. */
function Rendering({ value, empty }: { value: Rendered | null; empty: string }) {
  if (value === null) return <span className="text-subtle">{empty}</span>
  if ('text' in value) return <>{value.text === '' ? <span className="text-subtle">{empty}</span> : value.text}</>
  if ('unknown' in value) return <span className="text-warn-text">{words.preview.unknown(value.unknown)}</span>
  return <span className="text-muted-foreground">{words.preview.notShown}</span>
}

function Preview({ steps, more }: { steps: PreviewStep[]; more: number }) {
  return (
    <section aria-label={words.preview.title}>
      <h2 className="t-section">{words.preview.title}</h2>
      <p className="t-secondary mb-3">{words.preview.line}</p>
      {steps.length === 0 ? (
        <Panel className="px-4 py-3 t-cell text-muted-foreground">{words.preview.noText}</Panel>
      ) : (
        <ul className="flex flex-col gap-3">
          {steps.map((step) => (
            <li key={step.path}>
              <Panel className="flex flex-col gap-1 px-4 py-3" data-preview={step.kind}>
                <span className="flex items-center gap-2">
                  <Badge tone={step.kind === 'push' ? 'info' : 'neutral'}>
                    {step.kind === 'push' ? words.preview.push : words.preview.inbox}
                  </Badge>
                  <span className="mono-12 text-subtle">{step.path}</span>
                </span>
                <span className="t-body font-semibold break-words" data-field="title">
                  <Rendering value={step.title} empty={words.preview.noTitle} />
                </span>
                <span className="t-cell break-words text-muted-foreground" data-field="body">
                  <Rendering value={step.body} empty={copy.time.empty} />
                </span>
              </Panel>
            </li>
          ))}
        </ul>
      )}
      {more > 0 ? <p className="t-secondary mt-2">{words.preview.more(more)}</p> : null}
    </section>
  )
}

/** After an audience send: the server finds the recipients in slices, so the page asks until it has. */
function Resolving({ appId, triggerId }: { appId: string; triggerId: string }) {
  const writes = useNotifyWrites(appId)
  const status = useQuery({
    queryKey: [...keys.notify(appId), 'trigger', triggerId],
    queryFn: () => writes.triggerStatus(triggerId),
    // Asks every second while the server resolves; an error stops the asking and offers a retry.
    refetchInterval: (query) =>
      query.state.status === 'error'
        ? false
        : query.state.data?.status === 'resolving' || !query.state.data
          ? 1000
          : false,
    staleTime: 0,
  })
  const data = status.data
  if (status.isError && !data) {
    return (
      <p className="t-body" role="status" data-slot="resolving">
        {words.sent.statusFailed}{' '}
        <Button variant="link" className="h-auto p-0" onClick={() => void status.refetch()}>
          {copy.actions.tryAgain}
        </Button>
      </p>
    )
  }
  if (data?.status === 'refused') {
    return (
      <p className="t-body text-warn-text" role="alert" data-slot="resolving">
        {words.sent.refused(data.reason ?? '', data.counts?.recipients ?? null)}
      </p>
    )
  }
  return (
    <p className="t-body" role="status" data-slot="resolving">
      {!data || data.status === 'resolving' ? words.sent.resolving : words.sent.ready(data.counts?.recipients ?? 0)}
    </p>
  )
}

function SendForm({ appId }: { appId: string }) {
  const { search } = useNotifyApp()
  const writes = useNotifyWrites(appId)
  const action = useAction()
  const layers = useLayers<{ kind: 'confirm' }>()
  const workflows = useNotifyWorkflows(appId)

  const [workflowKey, setWorkflowKey] = useState(search.workflow ?? '')
  const [mode, setMode] = useState<Mode>('recipients')
  const [recipientsText, setRecipientsText] = useState('')
  const [audience, setAudience] = useState<AudienceDraft>(emptyAudience())
  const [dataText, setDataText] = useState('')
  const [problems, setProblems] = useState<Problems>({})
  const [sent, setSent] = useState<Sent | null>(null)

  const workflow = useNotifyWorkflow(appId, workflowKey)
  const definition = workflow.data?.versions.find((v) => v.version === workflow.data?.head.version)?.definition
  const data = parseData(dataText)
  const preview = useMemo(() => {
    const typed = parseData(dataText)
    return definition !== undefined && typed.ok ? previewOf(definition, typed.data) : null
  }, [definition, dataText])

  // The audience the form describes, and how many it reaches: asked once typing has paused.
  const audienceBody = audienceOf(audience)
  const binaryBad = audience.binary.trim() !== '' && !validBinaryRange(audience.binary.trim())
  const audienceKey = JSON.stringify(audienceBody)
  const settled = useSettled(audienceKey, 400)
  const counting = mode === 'audience' && audienceBody !== null && !binaryBad
  const count = useQuery({
    queryKey: [...keys.notify(appId), 'count', settled],
    queryFn: () => writes.countAudience(JSON.parse(settled) as NonNullable<typeof audienceBody>),
    enabled: counting && settled === audienceKey,
    staleTime: 0,
    retry: false,
  })
  const counted = counting && settled === audienceKey && count.data ? count.data : null

  const list = parseRecipients(recipientsText)
  const recipientCount = mode === 'recipients' ? (list.ok ? list.list.length : 0) : (counted?.recipients ?? 0)

  const choices = workflows.data?.items ?? []
  const keysShown =
    choices.some((w) => w.key === workflowKey) || workflowKey === ''
      ? choices
      : [...choices, { key: workflowKey, version: 0, active: false, category: null }]

  const check = (): boolean => {
    const found: Problems = {}
    if (!choices.find((w) => w.key === workflowKey && w.active)) found.workflow = words.workflowHelp
    if (mode === 'recipients') {
      if (!list.ok) {
        found.recipients =
          list.problem === 'none'
            ? words.recipientsNone
            : list.problem === 'many'
              ? words.recipientsMany(MAX_RECIPIENTS)
              : words.recipientsBad(list.entry)
      }
    } else if (audienceBody === null) found.audience = words.audience.none
    else if (binaryBad) found.binary = words.audience.binaryError
    if (!data.ok) found.data = data.problem === 'big' ? words.dataTooBig : words.dataError
    setProblems(found)
    const first = (['workflow', 'recipients', 'audience', 'binary', 'data'] as const).find((name) => found[name])
    if (first) {
      const target = {
        workflow: 'send-workflow',
        recipients: 'send-recipients',
        audience: 'send-platform',
        binary: 'send-binary',
        data: 'send-data',
      }[first]
      document.getElementById(target)?.focus({ preventScroll: true })
      return false
    }
    return mode === 'recipients' || (counted !== null && counted.recipients > 0)
  }

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!check()) return
    idempotencyKey.current = crypto.randomUUID()
    layers.show({ kind: 'confirm' }, document.activeElement as HTMLElement | null, '[data-action="send"]')
  }

  // One key per confirmation dialog: "Try again" after a lost answer replays the trigger instead of sending twice.
  const idempotencyKey = useRef('')
  const confirm = () =>
    void action.run(async () => {
      if (!data.ok) return
      const request =
        mode === 'recipients' && list.ok
          ? { recipients: list.list, data: data.data }
          : { audience: audienceBody ?? {}, data: data.data, confirm: counted?.recipients ?? 0 }
      const answer = await writes.trigger(workflowKey, request, idempotencyKey.current)
      layers.done(() => {
        setSent({ workflow: workflowKey, answer, audience: mode === 'audience' })
        toast.show(words.toast)
      })
    }, words.confirmDialog.failed)

  const updateAudience = (change: Partial<AudienceDraft>) => {
    setAudience((now) => ({ ...now, ...change }))
    setProblems((now) => ({ ...now, audience: undefined, binary: undefined }))
  }

  if (sent) {
    const s = words.sent
    const skipped = sent.answer.skipped
    return (
      <Panel className="flex flex-col gap-3 p-6" data-slot="sent" role="status">
        <h2 className="t-section flex items-center gap-2">
          <span className="text-good-icon">
            <Icon icon={CircleCheck} size={16} />
          </span>
          {sent.audience ? s.queuedTitle : s.title}
        </h2>
        {sent.answer.runs !== undefined ? <p className="t-body">{s.runs(sent.answer.runs)}</p> : null}
        {skipped && skipped.unknownUser > 0 ? (
          <p className="t-cell text-muted-foreground">{s.skippedUsers(skipped.unknownUser)}</p>
        ) : null}
        {skipped && skipped.noInstall > 0 ? (
          <p className="t-cell text-muted-foreground">{s.skippedInstalls(skipped.noInstall)}</p>
        ) : null}
        {sent.audience ? <Resolving appId={appId} triggerId={sent.answer.triggerId} /> : null}
        <p className="t-secondary">
          {s.trigger} <span className="mono-12 break-all">{sent.answer.triggerId}</span>
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button
            variant="secondary"
            onClick={() => {
              setSent(null)
              action.reset()
            }}
          >
            {s.again}
          </Button>
          <Button asChild variant="ghost">
            <Link href={notifyHref('/notifications/messages', { appId: search.appId, workflow: sent.workflow })}>
              {s.messages}
            </Link>
          </Button>
        </div>
      </Panel>
    )
  }

  const noWorkflows = workflows.isSuccess && !choices.some((w) => w.active)
  if (noWorkflows) {
    return (
      <Panel>
        <Empty level={2} icon={Send} title={words.noWorkflows.title}>
          {words.noWorkflows.line}
        </Empty>
      </Panel>
    )
  }
  if (workflows.isError && !workflows.data) {
    return (
      <Panel>
        <PanelError
          what={copy.errors.what.workflows}
          error={workflows.error}
          onRetry={() => void workflows.refetch()}
          retrying={workflows.isFetching}
        />
      </Panel>
    )
  }

  const a = words.audience
  return (
    <form onSubmit={onSubmit} noValidate className="flex max-w-[720px] flex-col gap-6">
      <Panel className="flex flex-col gap-5 p-4 sm:p-6">
        <Field
          label={words.workflow}
          htmlFor="send-workflow"
          help={words.workflowHelp}
          error={problems.workflow ?? null}
        >
          <NativeSelect
            id="send-workflow"
            value={workflowKey}
            aria-invalid={problems.workflow ? true : undefined}
            aria-describedby={[problems.workflow ? 'send-workflow-error' : null, 'send-workflow-help']
              .filter(Boolean)
              .join(' ')}
            onChange={(event) => {
              setWorkflowKey(event.target.value)
              setProblems((now) => ({ ...now, workflow: undefined }))
            }}
          >
            <option value="">{words.choose}</option>
            {keysShown.map((w) => (
              <option key={w.key} value={w.key} disabled={!w.active}>
                {w.active ? w.key : `${w.key} · ${notifyCopy.state.off}`}
              </option>
            ))}
          </NativeSelect>
        </Field>

        <div role="group" aria-labelledby="send-to-label" className="flex flex-col gap-3">
          <p id="send-to-label" className="t-label">
            {words.to}
          </p>
          <ToggleGroup
            aria-label={words.to}
            value={mode}
            onValueChange={(next) => {
              setMode(next as Mode)
              setProblems((now) => ({ ...now, recipients: undefined, audience: undefined, binary: undefined }))
            }}
            className="w-fit"
          >
            <ToggleGroupItem value="recipients">{words.modes.recipients}</ToggleGroupItem>
            <ToggleGroupItem value="audience">{words.modes.audience}</ToggleGroupItem>
          </ToggleGroup>
          {mode === 'recipients' ? (
            <Field
              label={words.recipients}
              htmlFor="send-recipients"
              help={words.recipientsHelp}
              error={problems.recipients ?? null}
            >
              <Textarea
                id="send-recipients"
                value={recipientsText}
                rows={4}
                aria-invalid={problems.recipients ? true : undefined}
                aria-describedby={[problems.recipients ? 'send-recipients-error' : null, 'send-recipients-help']
                  .filter(Boolean)
                  .join(' ')}
                onChange={(event) => {
                  setRecipientsText(event.target.value)
                  setProblems((now) => ({ ...now, recipients: undefined }))
                }}
                className="mono"
                {...plain}
              />
              {list.ok ? (
                <p className="t-secondary" data-slot="recipient-count">
                  {words.recipientsCount(list.list.length)}
                </p>
              ) : null}
            </Field>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label={a.platform} htmlFor="send-platform">
                  <NativeSelect
                    id="send-platform"
                    value={audience.platform}
                    onChange={(event) => updateAudience({ platform: event.target.value as AudienceDraft['platform'] })}
                  >
                    <option value="">{a.any}</option>
                    <option value="ios">{notifyCopy.platforms.ios}</option>
                    <option value="android">{notifyCopy.platforms.android}</option>
                  </NativeSelect>
                </Field>
                <Field label={a.users} htmlFor="send-users">
                  <NativeSelect
                    id="send-users"
                    value={audience.users}
                    onChange={(event) => updateAudience({ users: event.target.value as AudienceDraft['users'] })}
                  >
                    <option value="">{a.any}</option>
                    {(['all', 'identified', 'anonymous'] as const).map((u) => (
                      <option key={u} value={u}>
                        {a.usersOptions[u]}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
                <Field label={a.channel} htmlFor="send-channel" help={a.channelHelp} optional>
                  <Input
                    id="send-channel"
                    value={audience.channel}
                    onChange={(event) => updateAudience({ channel: event.target.value })}
                    aria-describedby="send-channel-help"
                    className="mono"
                    {...plain}
                  />
                </Field>
                <Field
                  label={a.binary}
                  htmlFor="send-binary"
                  help={a.binaryHelp}
                  error={problems.binary ?? null}
                  optional
                >
                  <Input
                    id="send-binary"
                    value={audience.binary}
                    aria-invalid={problems.binary ? true : undefined}
                    aria-describedby={[problems.binary ? 'send-binary-error' : null, 'send-binary-help']
                      .filter(Boolean)
                      .join(' ')}
                    onChange={(event) => updateAudience({ binary: event.target.value })}
                    className="mono"
                    {...plain}
                  />
                </Field>
                <Field label={a.update} htmlFor="send-update" help={a.updateHelp} optional>
                  <Input
                    id="send-update"
                    value={audience.update}
                    onChange={(event) => updateAudience({ update: event.target.value })}
                    aria-describedby="send-update-help"
                    className="mono"
                    {...plain}
                  />
                </Field>
                <Field label={a.rolledBack} htmlFor="send-rolled-back" help={a.rolledBackHelp} optional>
                  <Input
                    id="send-rolled-back"
                    value={audience.rolledBack}
                    onChange={(event) => updateAudience({ rolledBack: event.target.value })}
                    aria-describedby="send-rolled-back-help"
                    className="mono"
                    {...plain}
                  />
                </Field>
              </div>
              {problems.audience ? (
                <p role="alert" className="t-secondary text-crit-text">
                  {problems.audience}
                </p>
              ) : null}
              <div aria-live="polite" data-slot="audience-count" className="t-cell">
                {counting ? (
                  counted ? (
                    <>
                      <p className="font-medium">
                        {counted.recipients === 0
                          ? words.count.none
                          : words.count.result(counted.recipients, counted.installs)}
                      </p>
                      {counted.recipients > CONFIRM_ABOVE ? (
                        <p className="t-secondary mt-1">{words.count.over(CONFIRM_ABOVE)}</p>
                      ) : null}
                    </>
                  ) : count.isError ? (
                    <span className="flex items-center gap-2 text-crit-text">
                      {words.count.failed} {reason(count.error)}
                      <Button variant="ghost" onClick={() => void count.refetch()}>
                        {words.count.count}
                      </Button>
                    </span>
                  ) : (
                    <span className="text-muted-foreground">{words.count.checking}</span>
                  )
                ) : null}
              </div>
            </div>
          )}
        </div>

        <Field label={words.data} htmlFor="send-data" help={words.dataHelp} error={problems.data ?? null} optional>
          <Textarea
            id="send-data"
            value={dataText}
            rows={4}
            aria-invalid={problems.data ? true : undefined}
            aria-describedby={[problems.data ? 'send-data-error' : null, 'send-data-help'].filter(Boolean).join(' ')}
            onChange={(event) => {
              setDataText(event.target.value)
              setProblems((now) => ({ ...now, data: undefined }))
            }}
            className="mono"
            {...plain}
          />
        </Field>
      </Panel>

      {workflowKey !== '' ? (
        workflow.isPending ? (
          <p className="t-secondary" role="status">
            {words.preview.loading}
          </p>
        ) : preview ? (
          <Preview steps={preview.steps} more={preview.more} />
        ) : null
      ) : null}

      <div>
        <Button
          type="submit"
          variant="primary"
          data-action="send"
          onMouseDown={keepFieldFocus}
          disabled={mode === 'audience' && counting && counted?.recipients === 0}
        >
          {words.confirm}
        </Button>
      </div>

      {layers.layer ? (
        <div key={layers.layer.id}>
          <ConfirmSendDialog
            workflow={workflowKey}
            recipients={recipientCount}
            installs={mode === 'audience' ? (counted?.installs ?? 0) : null}
            busy={action.busy}
            failure={action.failure}
            onConfirm={confirm}
            open={layers.open}
            onClose={() => {
              action.setFailure(null)
              layers.close()
            }}
            onCloseAutoFocus={layers.restoreFocus}
          />
        </div>
      ) : null}
    </form>
  )
}

/**
 * Notifications → Send: pick a workflow, say who gets it (a list of ids, or an audience whose size the server counts as
 * the filters change), add data, and see the first steps rendered for the sample. `Send…` asks first, as every change
 * that reaches devices does; past 1,000 recipients the question says so and sends the count the member saw.
 */
export function NotificationsSend() {
  const { canSend } = useNotifyRole()
  return (
    <NotifyFrame tab="send">
      {(appId) => (canSend ? <SendForm appId={appId} /> : <Forbidden>{notifyCopy.forbidden.send}</Forbidden>)}
    </NotifyFrame>
  )
}
