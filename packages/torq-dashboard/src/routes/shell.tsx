import { Empty } from '@/components/ui/empty'
import { Panel } from '@/components/panel'
import { PageHeader } from '@/components/page-header'
import { copy } from '@/copy'
import { usePage } from '@/lib/page'

/** The console's one screen until its first views ship. */
export function Shell() {
  usePage()
  return (
    <>
      <PageHeader title={copy.projects.title} />
      <Panel>
        <Empty title={copy.shell.title}>{copy.shell.line}</Empty>
      </Panel>
    </>
  )
}
