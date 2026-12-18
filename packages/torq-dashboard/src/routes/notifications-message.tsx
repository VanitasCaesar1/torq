import { useParams } from '@tanstack/react-router'
import { SearchX } from 'lucide-react'
import { Link } from '@/components/link'
import { NotifyFrame, useNotifyApp } from '@/components/notify-frame'
import { DataRows, Fact, Facts, MessageStatus, type Column } from '@/components/notify-parts'
import { PanelError } from '@/components/notices'
import { BackLink } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { Region } from '@/components/region'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { ApiError } from '@/lib/api'
import { notifyHref, useNotifyMessage } from '@/lib/notify'
import type { NotifyMessageResponse } from 'torq-protocol'

const words = notifyCopy.messages

type Delivery = NotifyMessageResponse['deliveries'][number]

function MessageDetail({ appId, id }: { appId: string; id: string }) {
  const { search } = useNotifyApp()
  const query = useNotifyMessage(appId, id)
  const back = notifyHref('/notifications/messages', { appId: search.appId })
  const message = query.data
  const gone = query.error instanceof ApiError && query.error.code === 'message'
  const d = words.detail

  const columns: Column<Delivery>[] = [
    {
      head: d.deliveriesColumns.install,
      cell: (row) => (
        <Link
          href={notifyHref('/notifications/installs', { appId: search.appId, install: row.installId })}
          className="mono-12 block truncate text-foreground hover:underline"
          title={row.installId}
        >
          {row.installId}
        </Link>
      ),
    },
    { head: d.deliveriesColumns.provider, width: 96, cell: (row) => notifyCopy.providers[row.provider] },
    { head: d.deliveriesColumns.status, width: 148, cell: (row) => <MessageStatus status={row.status} /> },
    { head: d.deliveriesColumns.attempts, width: 88, cell: (row) => <span className="num">{row.attempts}</span> },
    {
      head: d.deliveriesColumns.sent,
      width: 128,
      cell: (row) =>
        row.sentAt ? <RelTime at={row.sentAt} /> : <span className="text-muted-foreground">{d.notYet}</span>,
    },
  ]

  return (
    <>
      <BackLink href={back} label={words.back} />
      <Region
        ready={!query.isPending}
        skeleton={
          <Panel className="p-4">
            <Bar width="30%" />
          </Panel>
        }
        data-stable="message"
      >
        {gone ? (
          <Panel>
            <Empty
              level={2}
              icon={SearchX}
              title={d.gone}
              action={
                <Button asChild>
                  <Link href={back}>{words.back}</Link>
                </Button>
              }
            >
              {d.goneLine}
            </Empty>
          </Panel>
        ) : query.isError || !message ? (
          <Panel>
            <PanelError
              what={copy.errors.what.message}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </Panel>
        ) : (
          <div className="flex flex-col gap-6">
            <h2 className="t-section min-w-0 break-words" id="message-title">
              {message.title ?? words.noTitle}
            </h2>
            <Facts>
              <Fact term={d.facts.status}>
                <MessageStatus status={message.status} />
              </Fact>
              {message.reason ? <Fact term={d.facts.reason}>{message.reason}</Fact> : null}
              <Fact term={d.facts.created}>
                <RelTime at={message.createdAt} />
              </Fact>
              {message.body ? <Fact term={d.text}>{message.body}</Fact> : null}
              <Fact term={d.facts.id} last>
                <span className="mono-12 break-all">{message.id}</span>
              </Fact>
            </Facts>
            <section aria-label={d.deliveries}>
              <h2 className="t-section mb-3">{d.deliveries}</h2>
              <Panel className="overflow-clip">
                {message.deliveries.length === 0 ? (
                  <Empty title={d.noDeliveries}>{d.noDeliveriesLine}</Empty>
                ) : (
                  <DataRows
                    rows={message.deliveries}
                    rowKey={(row) => `${row.installId}:${row.provider}`}
                    columns={columns}
                    card={(row) => (
                      <div className="py-1 pr-3">
                        <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
                          <span className="mono-12 min-w-0 flex-1 truncate">{row.installId}</span>
                          <MessageStatus status={row.status} />
                        </div>
                        <p className="t-secondary">
                          {notifyCopy.providers[row.provider]} · {d.attempts(row.attempts)}
                          {row.reason ? ` · ${row.reason}` : ''}
                        </p>
                      </div>
                    )}
                  />
                )}
              </Panel>
            </section>
          </div>
        )}
      </Region>
    </>
  )
}

/** Notifications → Messages → one message: what it said, why it has its status, and each push's delivery. */
export function NotificationsMessage() {
  const { id } = useParams({ strict: false }) as { id?: string }
  return (
    <NotifyFrame tab="messages" title={words.title}>
      {(appId) => <MessageDetail appId={appId} id={id ?? ''} />}
    </NotifyFrame>
  )
}
