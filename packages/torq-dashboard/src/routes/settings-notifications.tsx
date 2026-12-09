import { useQueryClient } from '@tanstack/react-query'
import { Ellipsis, TriangleAlert } from 'lucide-react'
import { useRef, useState } from 'react'
import type { AlertTarget, DashSettings } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Bar } from '@/components/skeletons'
import { SectionAction } from '@/components/section-action'
import { AddTargetDialog, SendsDialog } from '@/components/target-dialogs'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { api, keys, useSettings, useTargets } from '@/lib/api'
import { keepFieldFocus } from '@/lib/forms'
import { useDeferredRemoval } from '@/lib/deferred-removal'
import { useLayers } from '@/lib/layers'
import { isSender, sendsLabel, useTargetWrites } from '@/lib/notifications'
import { useOnline } from '@/lib/online'
import { reason } from '@/lib/reason'
import { formatClockOrDate } from '@/lib/time'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'

type Layer = { kind: 'add' } | { kind: 'change'; target: AlertTarget }

const words = copy.notifications

function Skeleton({ rows }: { rows: number }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-14 items-center gap-6 border-b border-border px-4 last:border-0">
          <Bar width={32} />
          <Bar width="30%" />
          <Bar width={64} />
        </div>
      ))}
    </div>
  )
}

/**
 * "Failing. Last error 10:42: <error>", one line with an ellipsis and the full text in a tooltip, after a critical
 * triangle. An error from an earlier day reads "Last error 4 Dec, 10:42". Empty when nothing has failed. On a phone there is no tooltip, so the text wraps instead.
 */
function LastDelivery({ target, wrap }: { target: AlertTarget; wrap?: boolean }) {
  if (target.lastError === null) return null
  const text = words.lastDelivery(
    target.lastErrorAt ? formatClockOrDate(new Date(target.lastErrorAt), new Date()) : null,
    target.lastError,
  )
  return (
    <Tooltip content={wrap ? null : text} side="top">
      <span
        data-slot="last-delivery"
        className={cn('flex min-w-0 items-start gap-2', wrap ? 't-secondary' : 't-cell items-center')}
      >
        <span className={cn('flex-none text-crit-icon', wrap && 'mt-0.5')}>
          <Icon icon={TriangleAlert} size={12} />
        </span>
        <span className={cn('min-w-0 num', wrap ? 'break-words' : 'truncate')}>{text}</span>
      </span>
    </Tooltip>
  )
}

/**
 * "3 not delivered": the messages Torq gave up on in the last 7 days and has not sent again, muted, after the last error
 * or alone. The sentence is in the tooltip and read out; on a phone there is no tooltip, so only the short text shows.
 */
function Undelivered({ target }: { target: AlertTarget }) {
  if (target.undelivered <= 0) return null
  return (
    <Tooltip content={words.undeliveredHint(target.undelivered)} side="top">
      <span data-slot="undelivered" className="t-cell flex-none whitespace-nowrap text-muted-foreground">
        <span aria-hidden="true">
          <span className="num">{target.undelivered}</span> {words.notDelivered}
        </span>
        <span className="sr-only">{words.undeliveredHint(target.undelivered)}</span>
      </span>
    </Tooltip>
  )
}

/** What the Last delivery cell and the phone card show: the last error, then the count not delivered. */
function Delivery({ target, wrap }: { target: AlertTarget; wrap?: boolean }) {
  if (target.lastError === null && target.undelivered <= 0) return null
  return (
    <span
      data-slot="delivery"
      className={cn('flex min-w-0 gap-x-3', wrap ? 'flex-wrap items-start gap-y-1' : 'items-center')}
    >
      <LastDelivery target={target} wrap={wrap} />
      <Undelivered target={target} />
    </span>
  )
}

function TargetSwitch({
  target,
  why,
  onChange,
}: {
  target: AlertTarget
  /** Why the switch can't be used now (offline), or null. */
  why: string | null
  onChange: (enabled: boolean) => void
}) {
  return (
    <Tooltip content={why}>
      <Switch
        checked={target.enabled}
        aria-disabled={why !== null || undefined}
        aria-label={words.switchFor(target.name)}
        data-target-switch={target.id}
        onCheckedChange={(next) => why === null && onChange(next)}
      />
    </Tooltip>
  )
}

/** `Send test`: "Sending…" in flight. It works on a switched-off target too. */
function TestButton({
  target,
  busy,
  why,
  onSend,
}: {
  target: AlertTarget
  busy: boolean
  why: string | null
  onSend: () => void
}) {
  return (
    <Tooltip content={why}>
      <Button
        size="sm"
        aria-label={busy ? undefined : words.sendTestFor(target.name)}
        disabled={why !== null}
        busy={busy}
        busyLabel={words.sending}
        data-target-test={target.id}
        onClick={onSend}
      >
        {words.sendTest}
      </Button>
    </Tooltip>
  )
}

/**
 * The `…` menu: `Send again`, `Change what it sends…` and `Delete target`. `Send again` needs messages Torq gave up on and
 * a target that is on, and only queues copies, so it asks nothing first.
 */
function RowMenu({
  target,
  why,
  onResend,
  onChange,
  onDelete,
}: {
  target: AlertTarget
  why: string | null
  onResend: () => void
  onChange: (from: HTMLElement | null) => void
  onDelete: () => void
}) {
  const resendWhy = why ?? (target.enabled ? null : words.resendOff)
  const nothing = target.undelivered <= 0
  const trigger = useRef<HTMLButtonElement | null>(null)
  // A menu that opened a dialog leaves focus to it; one that was only dismissed gives focus back to its button. A
  // deleted row has no button to go back to, so focus goes to the page's heading.
  const chose = useRef<'dialog' | 'delete' | null>(null)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          aria-label={words.actionsFor(target.name)}
          data-target-actions={target.id}
          className="coarse:size-11"
        >
          <Icon icon={Ellipsis} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          const what = chose.current
          chose.current = null
          if (what === null) return
          event.preventDefault()
          if (what === 'delete') document.getElementById('page-title')?.focus({ preventScroll: true })
        }}
      >
        <Tooltip content={resendWhy} side="left">
          <DropdownMenuItem
            data-target-resend={target.id}
            className="aria-disabled:text-disabled aria-disabled:data-[highlighted]:bg-transparent"
            aria-disabled={resendWhy !== null || nothing || undefined}
            onSelect={(event) => {
              if (resendWhy !== null || nothing) return event.preventDefault()
              onResend()
            }}
          >
            {words.resendItem}
          </DropdownMenuItem>
        </Tooltip>
        <Tooltip content={why} side="left">
          <DropdownMenuItem
            aria-disabled={why !== null || undefined}
            onSelect={(event) => {
              if (why !== null) return event.preventDefault()
              chose.current = 'dialog'
              onChange(trigger.current)
            }}
          >
            {words.changeItem}
          </DropdownMenuItem>
        </Tooltip>
        <Tooltip content={why} side="left">
          <DropdownMenuItem
            variant="destructive"
            aria-disabled={why !== null || undefined}
            onSelect={(event) => {
              if (why !== null) return event.preventDefault()
              chose.current = 'delete'
              onDelete()
            }}
          >
            {words.deleteItem}
          </DropdownMenuItem>
        </Tooltip>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Settings → Email (PR 17): the From address of email targets, in a 480 px form. It is the deployment's own setting
 * (`emailFrom`), so an empty field turns email off. `Save changes` stays off until something changes. The field is
 * checked when focus leaves it.
 */
function EmailSender() {
  const query = useSettings()
  const client = useQueryClient()
  const online = useOnline()
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const input = useRef<HTMLInputElement | null>(null)
  const w = words.email

  const settings = query.data
  const current = draft ?? settings?.emailFrom ?? ''
  const dirty = settings !== undefined && current.trim() !== (settings.emailFrom ?? '')
  const problem = (text: string) => (text.trim() === '' || isSender(text.trim()) ? null : w.error)

  const save = async () => {
    if (!settings || busy || !dirty) return
    const message = problem(current)
    setError(message)
    if (message) return input.current?.focus({ preventScroll: true })
    setBusy(true)
    setFailure(null)
    try {
      const saved = await api<DashSettings>('/v1/dash/settings', {
        method: 'PATCH',
        body: { emailFrom: current.trim() === '' ? null : current.trim() },
      })
      client.setQueryData(keys.settings, saved)
      void client.invalidateQueries({ queryKey: ['audit-log'] })
      setDraft(null)
      setError(null)
      toast.show(w.saved)
    } catch (cause) {
      setFailure(w.failed(reason(cause)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-8" data-slot="email-sender">
      <div className="mb-4 flex min-h-8 items-center">
        <h2 className="t-section">{w.title}</h2>
      </div>
      {query.isError && !settings ? (
        <Panel>
          <PanelError
            what={copy.errors.what.emailSettings}
            error={query.error}
            onRetry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        </Panel>
      ) : !settings ? (
        <div className="flex max-w-[480px] flex-col gap-1.5" aria-hidden="true">
          <Bar width={96} />
          <Panel className="h-8 w-full" />
          <Bar width="70%" />
        </div>
      ) : (
        <div className="max-w-[480px]">
          <Field label={w.label} htmlFor="email-from" help={w.help} error={error}>
            <Input
              ref={input}
              id="email-from"
              type="text"
              inputMode="email"
              value={current}
              readOnly={busy}
              aria-invalid={error ? true : undefined}
              aria-describedby={[error ? 'email-from-error' : null, 'email-from-help'].filter(Boolean).join(' ')}
              onChange={(event) => {
                setDraft(event.target.value)
                setFailure(null)
                // A field that was wrong is checked again as it is typed, so the message goes when it holds.
                if (error) setError(problem(event.target.value))
              }}
              onBlur={() => setError(problem(current))}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          {failure ? (
            <p
              role="alert"
              className="t-cell mt-5 flex items-start gap-2 rounded-6 border border-crit-border bg-crit-tint px-3 py-2 text-crit-text"
            >
              <span className="mt-0.5 flex-none text-crit-icon">
                <Icon icon={TriangleAlert} />
              </span>
              <span className="min-w-0">{failure}</span>
            </p>
          ) : null}
          <div className="mt-5">
            <Tooltip content={online ? undefined : copy.errors.offlineTooltip}>
              <Button
                variant="primary"
                disabled={!online || !dirty}
                busy={busy}
                busyLabel={w.saving}
                data-action="save-email-sender"
                onMouseDown={keepFieldFocus}
                onClick={() => void save()}
              >
                {w.save}
              </Button>
            </Tooltip>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Settings → Notifications (owner). The targets that get alerts and reports: a table with the On switch, what each
 * sends, its last failure and the messages not delivered, `Send test` and a `…` menu. `Add target…` is the action. A link, an address or a secret is
 * never shown after the target is made. Under 640 px each row is a card.
 *
 * The On switch and Delete apply at once: the switch goes back with an error toast if saving fails, and a deleted row
 * waits for its Undo toast before the request is sent.
 */
export function Notifications() {
  const targets = useTargets()
  const writes = useTargetWrites()
  const online = useOnline()
  const layers = useLayers<Layer>()
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set())
  const names = useRef(new Map<string, string>())
  // One Send again at a time for a target, so a second tap while the first is on its way queues nothing twice.
  const resending = useRef(new Set<string>())
  const deferred = useDeferredRemoval({
    message: copy.toast.targetDeleted,
    send: writes.remove,
    gone: writes.reload,
    failed: (id, why) => words.deleteFailed(names.current.get(id) ?? '', why),
  })
  const list = (targets.data?.targets ?? []).filter((t) => !deferred.hidden.has(t.id))
  const why = online ? null : copy.errors.offlineTooltip
  const failed = targets.isError && !targets.data
  const c = words.columns

  const sendTest = async (target: AlertTarget) => {
    if (testing.has(target.id)) return
    setTesting((old) => new Set(old).add(target.id))
    try {
      await writes.test(target.id)
      toast.show(words.testSent(target.name))
    } catch (error) {
      toast.error(words.testFailed(reason(error)))
    } finally {
      setTesting((old) => {
        const next = new Set(old)
        next.delete(target.id)
        return next
      })
    }
  }
  const resend = async (target: AlertTarget) => {
    if (resending.current.has(target.id)) return
    resending.current.add(target.id)
    try {
      const queued = await writes.resend(target.id)
      toast.show(queued === 0 ? words.resentNothing(target.name) : words.resent(queued, target.name))
    } catch (error) {
      toast.error(words.resendFailed(reason(error)))
    } finally {
      resending.current.delete(target.id)
    }
  }
  const remove = (target: AlertTarget) => {
    names.current.set(target.id, target.name)
    deferred.remove(target.id)
  }
  const add = (event: { currentTarget: HTMLElement }) =>
    layers.show({ kind: 'add' }, event.currentTarget, '[data-action="add-target"]')
  const change = (target: AlertTarget) => (from: HTMLElement | null) => layers.show({ kind: 'change', target }, from)

  const addButton = (primary: boolean, id: string) => (
    <Tooltip content={why}>
      <Button variant={primary ? 'primary' : 'secondary'} data-action={id} disabled={!online} onClick={add}>
        {words.add}
      </Button>
    </Tooltip>
  )
  const menu = (target: AlertTarget) => (
    <RowMenu
      target={target}
      why={why}
      onResend={() => void resend(target)}
      onChange={change(target)}
      onDelete={() => remove(target)}
    />
  )

  return (
    <>
      <SectionAction>{addButton(true, 'add-target')}</SectionAction>

      {targets.isPending || failed ? (
        <Panel
          className="overflow-clip"
          role="region"
          aria-label={copy.settings.names.notifications}
          aria-busy={targets.isPending || undefined}
        >
          {targets.isPending ? (
            <Skeleton rows={3} />
          ) : (
            <PanelError
              what={copy.errors.what.targets}
              error={targets.error}
              onRetry={() => void targets.refetch()}
              retrying={targets.isFetching}
            />
          )}
        </Panel>
      ) : list.length === 0 ? (
        <Panel>
          <Empty level={2} title={copy.empty.targets.title} action={addButton(false, 'add-target-empty')}>
            {copy.empty.targets.line}
          </Empty>
        </Panel>
      ) : (
        <section aria-label={words.table}>
          <div className="max-sm:hidden">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow className="h-8 hover:bg-transparent">
                  <TableHead className="w-[64px]">{c.on}</TableHead>
                  <TableHead className="w-[128px]">{c.target}</TableHead>
                  <TableHead className="w-[104px]">{c.kind}</TableHead>
                  <TableHead className="w-[144px]">{c.sends}</TableHead>
                  <TableHead>{c.lastDelivery}</TableHead>
                  <TableHead className="w-[144px] last:pr-2">
                    <span className="sr-only">{c.actions}</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((target) => (
                  <TableRow key={target.id} data-target={target.id} data-off={!target.enabled || undefined}>
                    <TableCell>
                      <TargetSwitch target={target} why={why} onChange={(next) => writes.toggle(target, next)} />
                    </TableCell>
                    <TableCell
                      className={cn('truncate-1 font-medium', !target.enabled && 'text-muted-foreground')}
                      title={target.name}
                    >
                      {target.name}
                    </TableCell>
                    <TableCell className={cn(!target.enabled && 'text-muted-foreground')}>
                      {words.kinds[target.kind]}
                    </TableCell>
                    <TableCell className={cn('truncate-1', !target.enabled && 'text-muted-foreground')}>
                      {sendsLabel(target.severities)}
                    </TableCell>
                    <TableCell>
                      <Delivery target={target} />
                    </TableCell>
                    <TableCell align="right" className="last:pr-2">
                      <span className="inline-flex items-center gap-1">
                        <TestButton
                          target={target}
                          busy={testing.has(target.id)}
                          why={why}
                          onSend={() => void sendTest(target)}
                        />
                        {menu(target)}
                      </span>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Panel className="overflow-clip sm:hidden">
            <ul>
              {list.map((target) => (
                <li
                  key={target.id}
                  data-target={target.id}
                  data-off={!target.enabled || undefined}
                  className="border-b border-border py-2 pr-1 pl-4 last:border-0"
                >
                  <div className="flex min-h-8 items-center gap-3 pr-3 coarse:min-h-11">
                    <span
                      className={cn(
                        't-cell min-w-0 flex-1 truncate font-medium',
                        !target.enabled && 'text-muted-foreground',
                      )}
                    >
                      {target.name}
                    </span>
                    <TargetSwitch target={target} why={why} onChange={(next) => writes.toggle(target, next)} />
                  </div>
                  <p className="t-secondary pr-3">
                    {words.kinds[target.kind]} · {sendsLabel(target.severities)}
                  </p>
                  {target.lastError !== null || target.undelivered > 0 ? (
                    <p className="mt-1 pr-3">
                      <Delivery target={target} wrap />
                    </p>
                  ) : null}
                  <div className="mt-1 flex items-center justify-between">
                    <TestButton
                      target={target}
                      busy={testing.has(target.id)}
                      why={why}
                      onSend={() => void sendTest(target)}
                    />
                    {menu(target)}
                  </div>
                </li>
              ))}
            </ul>
          </Panel>
          <p className="t-secondary mt-3">{words.reminders}</p>
        </section>
      )}

      {!targets.isPending && !failed ? <EmailSender /> : null}

      {layers.layer ? (
        <div key={layers.layer.id}>
          {layers.layer.kind === 'add' ? (
            <AddTargetDialog
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : (
            <SendsDialog
              target={layers.layer.target}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          )}
        </div>
      ) : null}
    </>
  )
}
