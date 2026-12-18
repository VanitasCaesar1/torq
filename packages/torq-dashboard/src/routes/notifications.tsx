import { Bell } from 'lucide-react'
import { CommandChip } from '@/components/command-chip'
import { Link } from '@/components/link'
import { NotifyFrame, useNotifyApp } from '@/components/notify-frame'
import { DataRows, MonoCell, WorkflowState, type Column } from '@/components/notify-parts'
import { PanelError, StaleRow } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { SkeletonRows } from '@/components/skeletons'
import { Empty } from '@/components/ui/empty'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { useNotifyWorkflows } from '@/lib/api'
import { notifyHref } from '@/lib/notify'
import { usePageStatus } from '@/lib/status'
import type { NotifyWorkflowSummary } from 'torq-protocol'

const words = notifyCopy.workflows

function Workflows({ appId }: { appId: string }) {
  const { search } = useNotifyApp()
  const list = useNotifyWorkflows(appId)
  const status = usePageStatus([list])
  const rows = list.data?.items ?? []
  const href = (key: string) =>
    notifyHref(`/notifications/workflows/${encodeURIComponent(key)}`, { appId: search.appId })

  const columns: Column<NotifyWorkflowSummary>[] = [
    {
      head: words.columns.workflow,
      cell: (row) => (
        <Link href={href(row.key)} className="mono-12 block truncate text-foreground hover:underline" title={row.key}>
          {row.key}
        </Link>
      ),
    },
    {
      head: words.columns.version,
      width: 104,
      cell: (row) => <span className="num">{words.versionN(row.version)}</span>,
    },
    { head: words.columns.state, width: 112, cell: (row) => <WorkflowState active={row.active} /> },
    {
      head: words.columns.category,
      width: 200,
      cell: (row) =>
        row.category ? <MonoCell value={row.category} /> : <span className="text-subtle">{copy.time.empty}</span>,
    },
  ]

  return (
    <>
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}
      <Region
        ready={!list.isPending}
        skeleton={
          <Panel className="overflow-clip">
            <SkeletonRows />
          </Panel>
        }
        data-stable="workflows"
      >
        <Panel className="overflow-clip" aria-label={words.table} role="region">
          {list.isError && !list.data ? (
            <PanelError
              what={copy.errors.what.workflows}
              error={list.error}
              onRetry={() => void list.refetch()}
              retrying={list.isFetching}
            />
          ) : rows.length === 0 ? (
            <Empty level={2} icon={Bell} title={words.empty.title} action={<CommandChip command={words.push} />}>
              {words.empty.line}
            </Empty>
          ) : (
            <DataRows
              rows={rows}
              rowKey={(row) => row.key}
              columns={columns}
              rowProps={(row) => ({ 'data-workflow': row.key })}
              card={(row) => (
                <div className="py-1 pr-3">
                  <div className="flex min-h-8 items-center gap-2 coarse:min-h-11">
                    <Link href={href(row.key)} className="mono-12 min-w-0 flex-1 truncate text-foreground">
                      {row.key}
                    </Link>
                    <WorkflowState active={row.active} />
                  </div>
                  <p className="t-secondary">
                    {words.versionN(row.version)}
                    {row.category ? ` · ${row.category}` : ''}
                  </p>
                </div>
              )}
            />
          )}
        </Panel>
      </Region>
    </>
  )
}

/** Notifications → Workflows: every workflow of the app, its current version and whether it is switched on. */
export function Notifications() {
  return <NotifyFrame tab="workflows">{(appId) => <Workflows appId={appId} />}</NotifyFrame>
}
