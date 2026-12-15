import { Ellipsis } from 'lucide-react'
import { useRef } from 'react'
import type { ProjectsResponse } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { ErrorReportsDialog, FeedbackDialog, RenameProjectDialog, displayName } from '@/components/project-dialogs'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useProjects, useSettings } from '@/lib/api'
import { useLayers } from '@/lib/layers'
import { useOnline } from '@/lib/online'

type Project = ProjectsResponse['projects'][number]
type Layer =
  | { kind: 'rename'; project: Project }
  | { kind: 'feedback'; project: Project; to: boolean }
  | { kind: 'errors'; project: Project; to: boolean }

const words = copy.settings.projects

/** Retention when the settings haven't come in (or can't be read): the server's default. */
const DEFAULT_RETENTION_DAYS = 180

function Skeleton({ rows }: { rows: number }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex h-14 items-center gap-6 border-b border-border px-4 last:border-0">
          <Bar width="30%" />
          <Bar width={32} />
          <Bar width={32} />
        </div>
      ))}
    </div>
  )
}

/** The name in 13/20 500 and, when the project has a name, its app id under it in mono 12 muted. */
const Name = ({ project }: { project: Project }) => (
  <span className="flex min-w-0 flex-col">
    <span className="truncate font-medium" data-slot="project-name">
      {displayName(project)}
    </span>
    {project.name ? (
      <span className="mono-12 truncate text-muted-foreground" data-slot="project-app-id">
        {project.appId}
      </span>
    ) : null}
  </span>
)

/**
 * The feedback switch. It shows what the server holds: choosing the other state only asks, with a dialog that says who
 * is affected, and the switch moves once the server has answered.
 */
function FeedbackSwitch({
  project,
  why,
  onAsk,
}: {
  project: Project
  /** Why the switch can't be used now (offline), or null. */
  why: string | null
  onAsk: (to: boolean, from: HTMLElement | null) => void
}) {
  const ref = useRef<HTMLButtonElement | null>(null)
  return (
    <Tooltip content={why}>
      <Switch
        ref={ref}
        checked={project.feedbackEnabled}
        aria-disabled={why !== null || undefined}
        aria-label={words.feedbackFor(displayName(project))}
        data-project-feedback={project.appId}
        onCheckedChange={(next) => why === null && onAsk(next, ref.current)}
      />
    </Tooltip>
  )
}

/** The Error reports switch: the same rule as feedback's, with its own dialog. */
function ErrorReportsSwitch({
  project,
  why,
  onAsk,
}: {
  project: Project
  why: string | null
  onAsk: (to: boolean, from: HTMLElement | null) => void
}) {
  const ref = useRef<HTMLButtonElement | null>(null)
  return (
    <Tooltip content={why}>
      <Switch
        ref={ref}
        checked={project.errorReports}
        aria-disabled={why !== null || undefined}
        aria-label={words.errorReportsFor(displayName(project))}
        data-project-error-reports={project.appId}
        onCheckedChange={(next) => why === null && onAsk(next, ref.current)}
      />
    </Tooltip>
  )
}

/** The `…` menu: one item, `Rename…`. */
function RowMenu({
  project,
  why,
  onRename,
}: {
  project: Project
  why: string | null
  onRename: (from: HTMLElement | null) => void
}) {
  const trigger = useRef<HTMLButtonElement | null>(null)
  // A menu that opened a dialog leaves focus to it; one that was only dismissed gives focus back to its button.
  const chose = useRef(false)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          aria-label={words.actionsFor(displayName(project))}
          data-project-actions={project.appId}
          className="coarse:size-11"
        >
          <Icon icon={Ellipsis} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!chose.current) return
          chose.current = false
          event.preventDefault()
        }}
      >
        <Tooltip content={why} side="left">
          <DropdownMenuItem
            aria-disabled={why !== null || undefined}
            onSelect={(event) => {
              if (why !== null) return event.preventDefault()
              chose.current = true
              onRename(trigger.current)
            }}
          >
            {words.rename}
          </DropdownMenuItem>
        </Tooltip>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Settings → Projects (owner). A table of the projects: name (and app id when it has a name), channel count, the
 * Feedback and Error reports switches and a `…` menu with Rename…. It has no primary action. Under 640 px each row is a card. Both
 * directions of each switch confirm, and nothing moves until the server answers.
 */
export function Projects() {
  const projects = useProjects()
  const settings = useSettings()
  const online = useOnline()
  const layers = useLayers<Layer>()
  const list = projects.data?.projects ?? []
  const why = online ? null : copy.errors.offlineTooltip
  const failed = projects.isError && !projects.data
  const retention = settings.data?.retentionDays ?? DEFAULT_RETENTION_DAYS
  const c = words.columns

  const ask = (project: Project) => (to: boolean, from: HTMLElement | null) =>
    layers.show({ kind: 'feedback', project, to }, from)
  const askErrors = (project: Project) => (to: boolean, from: HTMLElement | null) =>
    layers.show({ kind: 'errors', project, to }, from)
  const rename = (project: Project) => (from: HTMLElement | null) => layers.show({ kind: 'rename', project }, from)

  return (
    <>
      {projects.isPending || failed ? (
        <Panel
          className="overflow-clip"
          role="region"
          aria-label={copy.settings.names.projects}
          aria-busy={projects.isPending || undefined}
        >
          {projects.isPending ? (
            <Skeleton rows={3} />
          ) : (
            <PanelError
              what={copy.errors.what.projects}
              error={projects.error}
              onRetry={() => void projects.refetch()}
              retrying={projects.isFetching}
            />
          )}
        </Panel>
      ) : list.length === 0 ? (
        <Panel>
          <Empty level={2} title={copy.empty.projects.title}>
            {copy.empty.projects.line}
          </Empty>
        </Panel>
      ) : (
        <section aria-label={copy.settings.names.projects}>
          <div className="max-sm:hidden">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow className="h-8 hover:bg-transparent">
                  <TableHead>{c.project}</TableHead>
                  <TableHead align="right" className="w-[96px]">
                    {c.channels}
                  </TableHead>
                  <TableHead className="w-[96px]">{c.feedback}</TableHead>
                  <TableHead className="w-[120px]">{c.errorReports}</TableHead>
                  <TableHead className="w-[56px] last:pr-2">
                    <span className="sr-only">{c.actions}</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((project) => (
                  <TableRow key={project.appId} data-project={project.appId} className={project.name ? 'h-14' : ''}>
                    <TableCell className="truncate-1">
                      <Name project={project} />
                    </TableCell>
                    <TableCell align="right">{project.channels.length}</TableCell>
                    <TableCell>
                      <FeedbackSwitch project={project} why={why} onAsk={ask(project)} />
                    </TableCell>
                    <TableCell>
                      <ErrorReportsSwitch project={project} why={why} onAsk={askErrors(project)} />
                    </TableCell>
                    <TableCell align="right" className="last:pr-2">
                      <RowMenu project={project} why={why} onRename={rename(project)} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Panel className="overflow-clip sm:hidden">
            <ul>
              {list.map((project) => (
                <li
                  key={project.appId}
                  data-project={project.appId}
                  className="border-b border-border py-2 pr-1 pl-4 last:border-0"
                >
                  <div className="flex min-h-8 items-center gap-3 coarse:min-h-11">
                    <span className="t-cell min-w-0 flex-1 truncate font-medium">{displayName(project)}</span>
                    <RowMenu project={project} why={why} onRename={rename(project)} />
                  </div>
                  <p className="t-secondary num pr-3">
                    {project.name ? <span className="mono-12">{project.appId}</span> : null}
                    {project.name ? ' · ' : null}
                    {copy.projects.channelCount(project.channels.length)}
                  </p>
                  <div className="t-cell flex min-h-8 items-center gap-3 pr-3 coarse:min-h-11">
                    <span className="min-w-0 flex-1 text-muted-foreground">{c.feedback}</span>
                    <FeedbackSwitch project={project} why={why} onAsk={ask(project)} />
                  </div>
                  <div className="t-cell flex min-h-8 items-center gap-3 pr-3 coarse:min-h-11">
                    <span className="min-w-0 flex-1 text-muted-foreground">{c.errorReports}</span>
                    <ErrorReportsSwitch project={project} why={why} onAsk={askErrors(project)} />
                  </div>
                </li>
              ))}
            </ul>
          </Panel>
        </section>
      )}

      {layers.layer ? (
        <div key={layers.layer.id}>
          {layers.layer.kind === 'rename' ? (
            <RenameProjectDialog
              project={layers.layer.project}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onGone={() => {
                layers.close()
                void projects.refetch()
              }}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : layers.layer.kind === 'errors' ? (
            <ErrorReportsDialog
              project={layers.layer.project}
              to={layers.layer.to}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onGone={() => {
                layers.close()
                void projects.refetch()
              }}
              onCloseAutoFocus={layers.restoreFocus}
            />
          ) : (
            <FeedbackDialog
              project={layers.layer.project}
              to={layers.layer.to}
              retentionDays={retention}
              open={layers.open}
              onClose={layers.close}
              onDone={layers.done}
              onGone={() => {
                layers.close()
                void projects.refetch()
              }}
              onCloseAutoFocus={layers.restoreFocus}
            />
          )}
        </div>
      ) : null}
    </>
  )
}
