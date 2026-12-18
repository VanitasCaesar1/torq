import { useNavigate } from '@tanstack/react-router'
import { Smartphone, SearchX } from 'lucide-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import type { NotifyInstall } from 'torq-protocol'
import { Link } from '@/components/link'
import { EraseDialog } from '@/components/notify-dialogs'
import { NotifyFrame, useNotifyApp, useNotifyRole } from '@/components/notify-frame'
import { DataRows, LoadMore, MonoCell, RowActions, type Column } from '@/components/notify-parts'
import { PanelError, StaleRow } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { SkeletonRows } from '@/components/skeletons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { useNotifyInstalls } from '@/lib/api'
import { useLayers } from '@/lib/layers'
import { notifyHref } from '@/lib/notify'
import { usePageStatus } from '@/lib/status'

const words = notifyCopy.installs

type Layer = { kind: 'erase'; what: 'install' | 'user'; target: string }

const TextInput = (props: React.ComponentProps<typeof Input>) => (
  <Input autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false} className="mono" {...props} />
)

/** An install's push state: whether it can be reached, and why not. */
function Reach({ install }: { install: NotifyInstall }) {
  if (install.tokenError) return <Badge tone="crit">{words.tokenFailed}</Badge>
  if (!install.hasToken) return <Badge tone="neutral">{words.noToken}</Badge>
  return <span>{notifyCopy.permissions[install.permission]}</span>
}

function Installs({ appId }: { appId: string }) {
  const { search } = useNotifyApp()
  const { owner } = useNotifyRole()
  const navigate = useNavigate()
  const layers = useLayers<Layer>()
  const filter = { user: search.user, install: search.install }
  const list = useNotifyInstalls(appId, filter)
  const status = usePageStatus([list])
  const rows = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data])
  const filtered = Boolean(search.user || search.install)

  const [user, setUser] = useState(search.user ?? '')
  const [install, setInstall] = useState(search.install ?? '')
  useEffect(() => setUser(search.user ?? ''), [search.user])
  useEffect(() => setInstall(search.install ?? ''), [search.install])
  const go = (next: { user?: string; install?: string }) =>
    void navigate({
      to: '/notifications/installs' as never,
      search: { ...(search.appId ? { appId: search.appId } : {}), ...next } as never,
    })
  const submit = (event: FormEvent) => {
    event.preventDefault()
    go({ user: user.trim() || undefined, install: install.trim() || undefined })
  }

  const erase = (what: 'install' | 'user', id: string) => (from: HTMLElement | null) =>
    layers.show({ kind: 'erase', what, target: id }, from)
  const actions = (row: NotifyInstall) => (
    <RowActions
      label={words.actionsFor(row.installId)}
      items={[
        { label: words.eraseInstall, destructive: true, onSelect: erase('install', row.installId) },
        ...(row.userId ? [{ label: words.eraseUser, destructive: true, onSelect: erase('user', row.userId) }] : []),
      ]}
    />
  )

  const columns: Column<NotifyInstall>[] = [
    {
      head: words.columns.install,
      cell: (row) => (
        <Link
          href={notifyHref('/notifications/messages', { appId: search.appId, recipient: `i:${row.installId}` })}
          className="mono-12 block truncate text-foreground hover:underline"
          title={row.installId}
        >
          {row.installId}
        </Link>
      ),
    },
    { head: words.columns.platform, width: 96, cell: (row) => notifyCopy.platforms[row.platform] },
    {
      head: words.columns.user,
      width: 176,
      cell: (row) =>
        row.userId ? <MonoCell value={row.userId} /> : <span className="text-muted-foreground">{words.anonymous}</span>,
    },
    { head: words.columns.permission, width: 136, cell: (row) => <Reach install={row} /> },
    {
      head: words.columns.binary,
      width: 112,
      cell: (row) =>
        row.binaryVersion ? (
          <span className="mono-12">{row.binaryVersion}</span>
        ) : (
          <span className="text-subtle">{copy.time.empty}</span>
        ),
    },
    {
      head: words.columns.lastLaunch,
      width: 112,
      cell: (row) =>
        row.lastLaunchDay ? (
          <span className="num">{row.lastLaunchDay}</span>
        ) : (
          <span className="text-subtle">{copy.time.empty}</span>
        ),
    },
    ...(owner
      ? [{ head: words.columns.actions, width: 56, hidden: true, cell: actions } satisfies Column<NotifyInstall>]
      : []),
  ]

  return (
    <>
      <form
        onSubmit={submit}
        className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-start"
        role="search"
        aria-label={words.search}
      >
        <Field label={words.user} htmlFor="installs-user" help={words.userHelp}>
          <TextInput
            id="installs-user"
            value={user}
            onChange={(event) => setUser(event.target.value)}
            aria-describedby="installs-user-help"
          />
        </Field>
        <Field label={words.install} htmlFor="installs-install" help={words.installHelp}>
          <TextInput
            id="installs-install"
            value={install}
            onChange={(event) => setInstall(event.target.value)}
            aria-describedby="installs-install-help"
          />
        </Field>
        <div className="flex gap-2 sm:pt-[22px]">
          <Button type="submit" variant="secondary">
            {words.search}
          </Button>
          {filtered ? (
            <Button variant="ghost" onClick={() => go({})}>
              {copy.actions.clearFilters}
            </Button>
          ) : null}
        </div>
      </form>
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}
      <Region
        ready={!list.isPending}
        skeleton={
          <Panel className="overflow-clip">
            <SkeletonRows />
          </Panel>
        }
        data-stable="installs"
      >
        <Panel className="overflow-clip" aria-label={words.table} role="region">
          {list.isError && !list.data ? (
            <PanelError
              what={copy.errors.what.installs}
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
              <Empty level={2} icon={Smartphone} title={words.empty.title}>
                {words.empty.line}
              </Empty>
            )
          ) : (
            <DataRows
              rows={rows}
              rowKey={(row) => row.installId}
              columns={columns}
              rowProps={(row) => ({ 'data-install': row.installId })}
              card={(row) => (
                <div className="py-1">
                  <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
                    <Link
                      href={notifyHref('/notifications/messages', {
                        appId: search.appId,
                        recipient: `i:${row.installId}`,
                      })}
                      className="mono-12 min-w-0 flex-1 truncate text-foreground"
                    >
                      {row.installId}
                    </Link>
                    {owner ? actions(row) : null}
                  </div>
                  <p className="t-secondary pr-3">
                    {notifyCopy.platforms[row.platform]} · {row.userId ?? words.anonymous}
                    {row.binaryVersion ? ` · ${row.binaryVersion}` : ''}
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
          what={copy.errors.what.installs}
          onClick={() => void list.fetchNextPage()}
        />
      </Region>
      {layers.layer ? (
        <div key={layers.layer.id}>
          <EraseDialog
            appId={appId}
            kind={layers.layer.what}
            id={layers.layer.target}
            open={layers.open}
            onClose={layers.close}
            onDone={layers.done}
            onCloseAutoFocus={layers.restoreFocus}
          />
        </div>
      ) : null}
    </>
  )
}

/**
 * Notifications → Installs: find an install by its id or by the user it is signed in as. An owner can erase an install or a
 * user from a row's menu: it is the one place Torq can be told to forget someone.
 */
export function NotificationsInstalls() {
  return <NotifyFrame tab="installs">{(appId) => <Installs appId={appId} />}</NotifyFrame>
}
