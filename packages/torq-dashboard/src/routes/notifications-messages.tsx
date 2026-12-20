import { useNavigate } from '@tanstack/react-router'
import { Mail, SearchX } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { NotifyMessage } from 'torq-protocol'
import { Link } from '@/components/link'
import { NotifyFrame, useNotifyApp } from '@/components/notify-frame'
import { DataRows, LoadMore, MessageStatus, MonoCell, type Column } from '@/components/notify-parts'
import { PanelError, StaleRow } from '@/components/notices'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { Region } from '@/components/region'
import { SkeletonRows } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import {
  MESSAGE_STATUSES,
  notifyHref,
  type NotifySearch,
  useNotifyMessages,
  useNotifyWorkflows,
  validRecipientFilter,
} from '@/lib/notify'
import { usePageStatus } from '@/lib/status'

const words = notifyCopy.messages

function Messages({ appId }: { appId: string }) {
  const { search } = useNotifyApp()
  const navigate = useNavigate()
  const workflows = useNotifyWorkflows(appId)
  const filter = { workflow: search.workflow, recipient: search.recipient, status: search.status }
  const list = useNotifyMessages(appId, filter)
  const status = usePageStatus([list])
  const rows = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data])
  const filtered = Boolean(search.workflow || search.recipient || search.status)

  // The recipient box applies on Enter and when it loses focus, so a half-typed id never asks the server.
  const [recipient, setRecipient] = useState(search.recipient ?? '')
  const [invalid, setInvalid] = useState(false)
  useEffect(() => setRecipient(search.recipient ?? ''), [search.recipient])

  const go = (next: NotifySearch) =>
    void navigate({
      to: '/notifications/messages' as never,
      search: { ...(search.appId ? { appId: search.appId } : {}), ...next } as never,
    })
  const applyRecipient = () => {
    const text = recipient.trim()
    if (text === (search.recipient ?? '')) return
    if (text !== '' && !validRecipientFilter(text)) return setInvalid(true)
    setInvalid(false)
    go({ workflow: search.workflow, status: search.status, recipient: text || undefined })
  }

  const workflowKeys = useMemo(() => {
    const keys = (workflows.data?.items ?? []).map((w) => w.key)
    return search.workflow && !keys.includes(search.workflow) ? [...keys, search.workflow] : keys
  }, [workflows.data, search.workflow])

  const href = (id: string) => notifyHref(`/notifications/messages/${encodeURIComponent(id)}`, { appId: search.appId })
  const columns: Column<NotifyMessage>[] = [
    {
      head: words.columns.message,
      cell: (m) => (
        <Link
          href={href(m.id)}
          className="block truncate font-medium text-foreground hover:underline"
          title={m.title ?? undefined}
        >
          {m.title ?? <span className="font-normal text-muted-foreground">{words.noTitle}</span>}
        </Link>
      ),
    },
    {
      head: words.columns.workflow,
      width: 176,
      cell: (m) =>
        m.workflow ? <MonoCell value={m.workflow} /> : <span className="text-subtle">{copy.time.empty}</span>,
    },
    { head: words.columns.recipient, width: 176, cell: (m) => <MonoCell value={m.recipient} /> },
    { head: words.columns.channel, width: 80, cell: (m) => notifyCopy.channels[m.channel] },
    { head: words.columns.status, width: 140, cell: (m) => <MessageStatus status={m.status} /> },
    {
      head: words.columns.opened,
      width: 112,
      cell: (m) => (m.openedAt ? <RelTime at={m.openedAt} /> : <span className="text-subtle">{copy.time.empty}</span>),
    },
    { head: words.columns.created, width: 112, cell: (m) => <RelTime at={m.createdAt} /> },
  ]

  const filters = (
    <div
      role="group"
      aria-label={words.filters}
      className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_1.2fr_auto] sm:items-start"
    >
      <Field label={words.workflow} htmlFor="messages-workflow">
        <NativeSelect
          id="messages-workflow"
          value={search.workflow ?? ''}
          onChange={(event) =>
            go({ recipient: search.recipient, status: search.status, workflow: event.target.value || undefined })
          }
        >
          <option value="">{words.anyWorkflow}</option>
          {workflowKeys.map((key) => (
            <option key={key} value={key}>
              {key}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label={words.status} htmlFor="messages-status">
        <NativeSelect
          id="messages-status"
          value={search.status ?? ''}
          onChange={(event) =>
            go({ recipient: search.recipient, workflow: search.workflow, status: event.target.value || undefined })
          }
        >
          <option value="">{words.anyStatus}</option>
          {MESSAGE_STATUSES.map((s) => (
            <option key={s} value={s}>
              {notifyCopy.status[s]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field
        label={words.recipient}
        htmlFor="messages-recipient"
        help={words.recipientHelp}
        error={invalid ? words.recipientError : null}
      >
        <Input
          id="messages-recipient"
          value={recipient}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={[invalid ? 'messages-recipient-error' : null, 'messages-recipient-help']
            .filter(Boolean)
            .join(' ')}
          onChange={(event) => {
            setRecipient(event.target.value)
            setInvalid(false)
          }}
          onBlur={applyRecipient}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              applyRecipient()
            }
          }}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          className="mono"
        />
      </Field>
      {filtered ? (
        <div className="sm:pt-[22px]">
          <Button variant="ghost" onClick={() => go({})}>
            {copy.actions.clearFilters}
          </Button>
        </div>
      ) : null}
    </div>
  )

  return (
    <>
      {filters}
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}
      <Region
        ready={!list.isPending}
        skeleton={
          <Panel className="overflow-clip">
            <SkeletonRows />
          </Panel>
        }
        data-stable="messages"
      >
        <Panel className="overflow-clip" aria-label={words.table} role="region">
          {list.isError && !list.data ? (
            <PanelError
              what={copy.errors.what.messages}
              error={list.error}
              onRetry={() => void list.refetch()}
              retrying={list.isFetching}
            />
          ) : rows.length === 0 ? (
            filtered ? (
              <Empty
                level={2}
                icon={SearchX}
                title={words.filtered}
                action={<Button onClick={() => go({})}>{copy.actions.clearFilters}</Button>}
              />
            ) : (
              <Empty level={2} icon={Mail} title={words.empty.title}>
                {words.empty.line}
              </Empty>
            )
          ) : (
            <DataRows
              rows={rows}
              rowKey={(m) => m.id}
              columns={columns}
              rowProps={(m) => ({ 'data-message': m.id })}
              card={(m) => (
                <div className="py-1 pr-3">
                  <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
                    <Link href={href(m.id)} className="t-cell min-w-0 flex-1 truncate font-medium text-foreground">
                      {m.title ?? <span className="font-normal text-muted-foreground">{words.noTitle}</span>}
                    </Link>
                    <MessageStatus status={m.status} />
                  </div>
                  <p className="t-secondary break-all">
                    {m.workflow ? `${m.workflow} · ` : ''}
                    {m.recipient} · <RelTime at={m.createdAt} />
                    {m.openedAt ? (
                      <>
                        {' · '}
                        {/* `break-all` above is for long ids; this phrase moves to the next line whole. */}
                        <span className="whitespace-nowrap">
                          {words.opened} <RelTime at={m.openedAt} />
                        </span>
                      </>
                    ) : null}
                  </p>
                </div>
              )}
            />
          )}
        </Panel>
        <LoadMore
          show={Boolean(list.hasNextPage)}
          busy={list.isFetchingNextPage}
          failed={list.isFetchNextPageError}
          what={copy.errors.what.messages}
          onClick={() => void list.fetchNextPage()}
        />
      </Region>
    </>
  )
}

/** Notifications → Messages: the log, newest first, filtered by workflow, recipient and status in the address. */
export function NotificationsMessages() {
  return <NotifyFrame tab="messages">{(appId) => <Messages appId={appId} />}</NotifyFrame>
}
