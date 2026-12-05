import { useParams } from '@tanstack/react-router'
import { ChannelPanel, ColumnHeader } from '@/components/channel-rows'
import { PanelError, StaleRow } from '@/components/notices'
import { BackLink, PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { SkeletonRows } from '@/components/skeletons'
import { copy } from '@/copy'
import { useProjects } from '@/lib/api'
import { usePage } from '@/lib/page'
import { usePageStatus } from '@/lib/status'
import { NotFound } from '@/routes/not-found'

/** One project: the Projects page's column header and exactly one Panel, without the panel header. */
export function Project() {
  const { appId } = useParams({ strict: false }) as { appId: string }
  const query = useProjects()
  const status = usePageStatus([query])
  const project = query.data?.projects.find((p) => p.appId === appId)
  const name = project ? (project.name ?? project.appId) : appId
  usePage(name)

  if (query.data && !project) return <NotFound />
  return (
    <>
      <BackLink href="/" label={copy.nav.projects} />
      <PageHeader
        title={
          <>
            {name}
            {project?.name ? (
              <span className="mono ml-0.5 font-normal text-muted-foreground">{project.appId}</span>
            ) : null}
          </>
        }
        actions={
          project ? (
            <span className="t-secondary">{copy.projects.channelCount(project.channels.length)}</span>
          ) : undefined
        }
      />
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}
      {query.isError && !project ? null : <ColumnHeader />}
      <Region
        ready={project !== undefined || query.isError}
        skeleton={
          <Panel>
            <SkeletonRows />
          </Panel>
        }
      >
        {query.isError && !project ? (
          <Panel>
            <PanelError
              what={copy.errors.what.projects}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </Panel>
        ) : project ? (
          <ChannelPanel project={project} header={false} />
        ) : null}
      </Region>
    </>
  )
}
