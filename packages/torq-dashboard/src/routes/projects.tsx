import { Layers } from 'lucide-react'
import { ChannelPanel, ColumnHeader } from '@/components/channel-rows'
import { CommandChip } from '@/components/command-chip'
import { PanelError, StaleRow } from '@/components/notices'
import { PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { SkeletonRows } from '@/components/skeletons'
import { Empty } from '@/components/ui/empty'
import { copy } from '@/copy'
import { useProjects } from '@/lib/api'
import { usePage } from '@/lib/page'
import { usePageStatus } from '@/lib/status'

/** Projects: one Panel per project, 16 px apart, under one column header. */
export function Projects() {
  usePage(copy.projects.title)
  const query = useProjects()
  const status = usePageStatus([query])
  const projects = query.data?.projects
  // Column names sit over rows only: not over an empty or failed Panel, but they are there while loading.
  const showColumns = projects ? projects.length > 0 : !query.isError

  return (
    <>
      <PageHeader title={copy.projects.title} />
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}
      {showColumns ? <ColumnHeader /> : null}
      <Region
        ready={projects !== undefined || query.isError}
        skeleton={
          <Panel>
            <SkeletonRows />
          </Panel>
        }
      >
        {query.isError && !projects ? (
          <Panel>
            <PanelError
              what={copy.errors.what.projects}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </Panel>
        ) : projects && projects.length === 0 ? (
          <Panel>
            <Empty
              level={2}
              icon={Layers}
              title={copy.empty.projects.title}
              action={<CommandChip command={copy.commands.publish} />}
            >
              {copy.empty.projects.line}
            </Empty>
          </Panel>
        ) : (
          <div className="flex flex-col gap-4">
            {projects?.map((project) => (
              <ChannelPanel key={project.appId} project={project} header />
            ))}
          </div>
        )}
      </Region>
    </>
  )
}
