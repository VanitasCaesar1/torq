import { Ban, CircleCheck, KeyRound, TriangleAlert, Webhook } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import type { NotifyCredential, NotifyEnvironment, NotifyUserKey, NotifyWebhook } from 'torq-protocol'
import { Forbidden } from '@/components/forbidden'
import { Icon } from '@/components/icon'
import {
  AddKeyDialog,
  AddWebhookDialog,
  CredentialDialog,
  RemoveCredentialDialog,
  RemoveWebhookDialog,
  RetireKeyDialog,
} from '@/components/notify-dialogs'
import { NotifyFrame, useNotifyRole } from '@/components/notify-frame'
import { DataRows, MonoCell, RowActions, type Column } from '@/components/notify-parts'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { SkeletonRows } from '@/components/skeletons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { useNotifyCredentials, useNotifyKeys, useNotifyWebhooks } from '@/lib/api'
import { useLayers } from '@/lib/layers'
import { credentialName, useNotifyWrites } from '@/lib/notify'
import { useOnline } from '@/lib/online'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

const words = notifyCopy.settings

type Layer =
  | { kind: 'credential'; provider: 'apns' | 'fcm'; replace: boolean; environment?: NotifyEnvironment }
  | { kind: 'remove-credential'; provider: string; name: string }
  | { kind: 'add-key' }
  | { kind: 'retire-key'; kid: string }
  | { kind: 'add-webhook' }
  | { kind: 'remove-webhook'; hook: string; host: string }

/** The state of a provider key: whether pushes get through, and why not. The server's breaker says it. */
function CredentialState({ credential }: { credential: NotifyCredential }) {
  const w = words.credentials
  if (credential.unreadable) {
    return (
      <Tooltip content={w.unreadableLine}>
        <Badge tone="warn" data-state="unreadable">
          <Icon icon={TriangleAlert} size={12} />
          {w.unreadable}
        </Badge>
      </Tooltip>
    )
  }
  if (credential.breaker.state === 'open') {
    const why = credential.breaker.reason ? w.refusedReason(credential.breaker.reason) : undefined
    return (
      <Tooltip content={why}>
        <Badge tone="crit" data-state="open" aria-label={why ?? w.refused}>
          <Icon icon={TriangleAlert} size={12} />
          {w.refused}
        </Badge>
      </Tooltip>
    )
  }
  return (
    <Badge tone="good" data-state="closed">
      <Icon icon={CircleCheck} size={12} />
      {w.working}
    </Badge>
  )
}

/** What a credential's `meta` holds, in a line: APNs `keyId · teamId · topic`; FCM `projectId · clientEmail`. */
const detailsOf = (credential: NotifyCredential): string =>
  (credential.provider === 'apns'
    ? [credential.meta.keyId, credential.meta.teamId, credential.meta.topic]
    : [credential.meta.projectId, credential.meta.clientEmail]
  )
    .filter(Boolean)
    .join(' · ')

const Section = ({
  title,
  line,
  actions,
  children,
}: {
  title: string
  line: string
  actions: ReactNode
  children: ReactNode
}) => (
  <section className="flex flex-col gap-3">
    <div className="flex items-start justify-between gap-4 max-sm:flex-col max-sm:items-stretch">
      <div className="min-w-0">
        <h2 className="t-section">{title}</h2>
        <p className="t-secondary max-w-[64ch]">{line}</p>
      </div>
      <div className="flex flex-none flex-wrap items-center gap-2">{actions}</div>
    </div>
    {children}
  </section>
)

/** A list in a Panel: the skeleton while it loads, the panel error when it fails, the empty state, or the rows. */
function Body<T>({
  query,
  what,
  rows,
  empty,
  emptyIcon,
  columns,
  rowKey,
  card,
}: {
  query: {
    isPending: boolean
    isError: boolean
    data: unknown
    error: unknown
    refetch: () => unknown
    isFetching: boolean
  }
  what: string
  rows: T[]
  empty: { title: string; line: string }
  emptyIcon: typeof KeyRound
  columns: Column<T>[]
  rowKey: (row: T) => string
  card: (row: T) => ReactNode
}) {
  return (
    <Panel className="overflow-clip" role="region" aria-label={what} aria-busy={query.isPending || undefined}>
      {query.isPending ? (
        <SkeletonRows rows={2} />
      ) : query.isError && !query.data ? (
        <PanelError what={what} error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
      ) : rows.length === 0 ? (
        <Empty icon={emptyIcon} title={empty.title}>
          {empty.line}
        </Empty>
      ) : (
        <DataRows rows={rows} rowKey={rowKey} columns={columns} card={card} />
      )}
    </Panel>
  )
}

function Settings({ appId }: { appId: string }) {
  const online = useOnline()
  const layers = useLayers<Layer>()
  const credentials = useNotifyCredentials(appId)
  const userKeys = useNotifyKeys(appId)
  const webhooks = useNotifyWebhooks(appId)
  const writes = useNotifyWrites(appId)
  const offline = online ? undefined : copy.errors.offlineTooltip

  const add = (layer: Layer, restore: string) => (event: { currentTarget: HTMLElement }) =>
    layers.show(layer, event.currentTarget, restore)
  const button = (label: string, layer: Layer, id: string) => (
    <Tooltip content={offline}>
      <Button variant="secondary" data-action={id} disabled={!online} onClick={add(layer, `[data-action="${id}"]`)}>
        {label}
      </Button>
    </Tooltip>
  )

  const credentialRows = credentials.data?.items ?? []
  const keyRows = userKeys.data?.items ?? []
  const hookRows = webhooks.data?.items ?? []
  const sortedKeys = useMemo(() => [...keyRows].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [keyRows])

  const c = words.credentials
  const credentialColumns: Column<NotifyCredential>[] = [
    {
      head: c.columns.provider,
      width: 144,
      cell: (row) => (
        <span className="font-medium">
          {notifyCopy.providers[row.provider]}
          {row.environment === 'all' ? '' : ` · ${c.environments[row.environment]}`}
        </span>
      ),
    },
    { head: c.columns.details, cell: (row) => <MonoCell value={detailsOf(row)} /> },
    { head: c.columns.fingerprint, width: 168, cell: (row) => <MonoCell value={row.fingerprint} /> },
    { head: c.columns.state, width: 136, cell: (row) => <CredentialState credential={row} /> },
    { head: c.columns.actions, width: 56, hidden: true, cell: (row) => credentialActions(row) },
  ]
  function credentialActions(row: NotifyCredential) {
    const name = credentialName(row)
    return (
      <RowActions
        label={c.actionsFor(name)}
        items={[
          {
            label: c.replace,
            onSelect: (from) =>
              layers.show(
                { kind: 'credential', provider: row.provider, replace: true, environment: row.environment },
                from,
              ),
          },
          {
            label: c.remove,
            destructive: true,
            // The server removes the provider's keys in every environment, so the dialog names the provider.
            onSelect: (from) =>
              layers.show(
                { kind: 'remove-credential', provider: row.provider, name: c.removeDialog.target(row.provider) },
                from,
              ),
          },
        ]}
      />
    )
  }

  const k = words.keys
  const keyColumns: Column<NotifyUserKey>[] = [
    { head: k.columns.kid, cell: (row) => <MonoCell value={row.kid} /> },
    { head: k.columns.created, width: 128, cell: (row) => <RelTime at={row.createdAt} /> },
    {
      head: k.columns.state,
      width: 128,
      cell: (row) =>
        row.retiredAt ? (
          <Badge tone="neutral">
            <Icon icon={Ban} size={12} />
            {k.retired}
          </Badge>
        ) : (
          <Badge tone="good">
            <Icon icon={CircleCheck} size={12} />
            {k.active}
          </Badge>
        ),
    },
    {
      head: k.columns.actions,
      width: 56,
      hidden: true,
      cell: (row) =>
        row.retiredAt ? null : (
          <RowActions
            label={k.actionsFor(row.kid)}
            items={[
              {
                label: k.retire,
                destructive: true,
                onSelect: (from) => layers.show({ kind: 'retire-key', kid: row.kid }, from),
              },
            ]}
          />
        ),
    },
  ]

  const h = words.webhooks
  const testHook = async (hook: NotifyWebhook) => {
    try {
      const answer = await writes.testWebhook(hook.id)
      toast.show(h.testAnswered(hook.url, answer.status))
    } catch (error) {
      toast.error(h.testFailed(reason(error)))
    }
  }
  const hookActions = (hook: NotifyWebhook) => (
    <RowActions
      label={h.actionsFor(hook.url)}
      items={[
        { label: h.test, opens: false, onSelect: () => void testHook(hook) },
        {
          label: h.remove,
          destructive: true,
          onSelect: (from) => layers.show({ kind: 'remove-webhook', hook: hook.id, host: hook.url }, from),
        },
      ]}
    />
  )
  const hookColumns: Column<NotifyWebhook>[] = [
    { head: h.columns.url, cell: (row) => <MonoCell value={row.url} /> },
    { head: h.columns.events, width: 112, cell: (row) => <span className="num">{h.events(row.events.length)}</span> },
    {
      head: h.columns.state,
      width: 240,
      cell: (row) =>
        row.lastError ? (
          <Tooltip content={h.lastError(row.lastError)}>
            <Badge tone="crit">
              <Icon icon={TriangleAlert} size={12} />
              <span className="max-w-[180px] truncate">{h.lastError(row.lastError)}</span>
            </Badge>
          </Tooltip>
        ) : (
          <Badge tone={row.enabled ? 'good' : 'neutral'}>
            <Icon icon={row.enabled ? CircleCheck : Ban} size={12} />
            {row.enabled ? h.on : h.off}
          </Badge>
        ),
    },
    { head: h.columns.actions, width: 56, hidden: true, cell: hookActions },
  ]

  const cardTop = (name: ReactNode, tail: ReactNode) => (
    <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
      <span className="t-cell min-w-0 flex-1 truncate font-medium">{name}</span>
      {tail}
    </div>
  )

  return (
    <div className="flex max-w-[960px] flex-col gap-10">
      <Section
        title={c.title}
        line={c.line}
        actions={
          <>
            {button(c.addApns, { kind: 'credential', provider: 'apns', replace: false }, 'add-apns')}
            {button(c.addFcm, { kind: 'credential', provider: 'fcm', replace: false }, 'add-fcm')}
          </>
        }
      >
        <Body
          query={credentials}
          what={c.table}
          rows={credentialRows}
          empty={c.empty}
          emptyIcon={KeyRound}
          columns={credentialColumns}
          rowKey={(row) => `${row.provider}:${row.environment}`}
          card={(row) => (
            <div className="py-1">
              {cardTop(
                <>
                  {notifyCopy.providers[row.provider]}
                  {row.environment === 'all' ? '' : ` · ${c.environments[row.environment]}`}
                </>,
                <>
                  <CredentialState credential={row} />
                  {credentialActions(row)}
                </>,
              )}
              <p className="t-secondary break-all pr-3">{detailsOf(row)}</p>
              <p className="mono-12 pr-3 text-subtle">{row.fingerprint}</p>
            </div>
          )}
        />
      </Section>

      <Section title={k.title} line={k.line} actions={button(k.add, { kind: 'add-key' }, 'add-key')}>
        <Body
          query={userKeys}
          what={k.table}
          rows={sortedKeys}
          empty={k.empty}
          emptyIcon={KeyRound}
          columns={keyColumns}
          rowKey={(row) => row.kid}
          card={(row) => (
            <div className="py-1">
              {cardTop(
                <span className="mono-12">{row.kid}</span>,
                row.retiredAt ? (
                  <Badge tone="neutral">
                    <Icon icon={Ban} size={12} />
                    {k.retired}
                  </Badge>
                ) : (
                  <>
                    <Badge tone="good">
                      <Icon icon={CircleCheck} size={12} />
                      {k.active}
                    </Badge>
                    <RowActions
                      label={k.actionsFor(row.kid)}
                      items={[
                        {
                          label: k.retire,
                          destructive: true,
                          onSelect: (from) => layers.show({ kind: 'retire-key', kid: row.kid }, from),
                        },
                      ]}
                    />
                  </>
                ),
              )}
              <p className="t-secondary pr-3">
                <RelTime at={row.createdAt} />
              </p>
            </div>
          )}
        />
      </Section>

      <Section title={h.title} line={h.line} actions={button(h.add, { kind: 'add-webhook' }, 'add-webhook')}>
        <Body
          query={webhooks}
          what={h.table}
          rows={hookRows}
          empty={h.empty}
          emptyIcon={Webhook}
          columns={hookColumns}
          rowKey={(row) => row.id}
          card={(row) => (
            <div className="py-1">
              {cardTop(<span className="mono-12">{row.url}</span>, hookActions(row))}
              <p className="t-secondary pr-3">
                {h.events(row.events.length)} · {row.enabled ? h.on : h.off}
              </p>
              {row.lastError ? <p className="t-secondary pr-3 text-crit-text">{h.lastError(row.lastError)}</p> : null}
            </div>
          )}
        />
      </Section>

      {layers.layer ? (
        <div key={layers.layer.id}>
          {layers.layer.kind === 'credential' ? (
            <CredentialDialog
              appId={appId}
              provider={layers.layer.provider}
              replace={layers.layer.replace}
              environment={layers.layer.environment}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : layers.layer.kind === 'remove-credential' ? (
            <RemoveCredentialDialog
              appId={appId}
              provider={layers.layer.provider}
              name={layers.layer.name}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : layers.layer.kind === 'add-key' ? (
            <AddKeyDialog
              appId={appId}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : layers.layer.kind === 'retire-key' ? (
            <RetireKeyDialog
              appId={appId}
              kid={layers.layer.kid}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : layers.layer.kind === 'add-webhook' ? (
            <AddWebhookDialog
              appId={appId}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : (
            <RemoveWebhookDialog
              appId={appId}
              id={layers.layer.hook}
              host={layers.layer.host}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onCloseAutoFocus={layers.restoreFocus}
            />
          )}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Notifications → Settings: the provider credentials with their fingerprints and the circuit breaker's state, the keys
 * that sign user tokens, and the webhooks. All of it is owner-only: it holds the keys that reach every device.
 */
export function NotificationsSettings() {
  const { owner } = useNotifyRole()
  return (
    <NotifyFrame tab="settings">
      {(appId) => (owner ? <Settings appId={appId} /> : <Forbidden>{notifyCopy.forbidden.settings}</Forbidden>)}
    </NotifyFrame>
  )
}
