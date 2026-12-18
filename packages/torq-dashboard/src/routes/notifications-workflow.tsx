import { useNavigate, useParams } from '@tanstack/react-router'
import { SearchX } from 'lucide-react'
import { Link } from '@/components/link'
import { NotifyFrame, useNotifyApp, useNotifyRole } from '@/components/notify-frame'
import { DataRows, Fact, Facts, MonoCell, WorkflowState, type Column } from '@/components/notify-parts'
import { PanelError } from '@/components/notices'
import { BackLink } from '@/components/page-header'
import { Panel, PanelHeader } from '@/components/panel'
import { RelTime } from '@/components/rel-time'
import { Region } from '@/components/region'
import { Bar } from '@/components/skeletons'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { ApiError } from '@/lib/api'
import { categoryOf, definitionText, isRequired, notifyHref, stepCount, useNotifyWorkflow } from '@/lib/notify'
import type { NotifyWorkflowVersion } from 'torq-protocol'

const words = notifyCopy.workflows

function WorkflowDetail({ appId, wfKey }: { appId: string; wfKey: string }) {
  const { search } = useNotifyApp()
  const { canSend } = useNotifyRole()
  const navigate = useNavigate()
  const query = useNotifyWorkflow(appId, wfKey)
  const back = notifyHref('/notifications', { appId: search.appId })
  const head = query.data?.head
  const versions = [...(query.data?.versions ?? [])].sort((a, b) => b.version - a.version)
  const wanted = Number(search.version)
  const shown =
    versions.find((v) => v.version === wanted) ?? versions.find((v) => v.version === head?.version) ?? versions[0]
  const gone = query.error instanceof ApiError && query.error.code === 'workflow'

  const choose = (version: number) =>
    void navigate({
      to: `/notifications/workflows/${encodeURIComponent(wfKey)}` as never,
      search: { ...(search.appId ? { appId: search.appId } : {}), version: String(version) } as never,
      replace: true,
    })

  const sendTip = !canSend ? notifyCopy.sendTip : head && !head.active ? words.sendOff : undefined
  const sendHref = notifyHref('/notifications/send', { appId: search.appId, workflow: wfKey })
  const send = (
    <Tooltip content={sendTip}>
      {sendTip ? (
        <Button variant="primary" disabled>
          {words.send}
        </Button>
      ) : (
        <Button asChild variant="primary" data-action="send-workflow">
          <Link href={sendHref}>{words.send}</Link>
        </Button>
      )}
    </Tooltip>
  )

  const columns: Column<NotifyWorkflowVersion>[] = [
    {
      head: words.versionsColumns.version,
      width: 96,
      cell: (v) => <span className="num">{words.versionN(v.version)}</span>,
    },
    { head: words.versionsColumns.hash, cell: (v) => <MonoCell value={v.hash} /> },
    { head: words.versionsColumns.pushed, width: 128, cell: (v) => <RelTime at={v.createdAt} /> },
    {
      head: words.versionsColumns.actions,
      width: 144,
      hidden: true,
      cell: (v) =>
        v.version === shown?.version ? (
          <span className="t-cell mr-2 text-muted-foreground">{words.shown}</span>
        ) : (
          <Button variant="ghost" aria-label={words.showFor(v.version)} onClick={() => choose(v.version)}>
            {words.show}
          </Button>
        ),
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
        data-stable="workflow"
      >
        {gone ? (
          <Panel>
            <Empty
              level={2}
              icon={SearchX}
              title={copy.errors.notFound.title}
              action={
                <Button asChild>
                  <Link href={back}>{words.back}</Link>
                </Button>
              }
            >
              {copy.errors.notFound.line}
            </Empty>
          </Panel>
        ) : query.isError || !head ? (
          <Panel>
            <PanelError
              what={copy.errors.what.workflow}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </Panel>
        ) : (
          <div className="flex flex-col gap-6">
            <div className="flex items-center justify-between gap-3">
              <h2 className="t-section mono min-w-0 break-all" id="workflow-key">
                {wfKey}
              </h2>
              {send}
            </div>
            <Facts>
              <Fact term={words.facts.version}>
                <span className="num">{words.versionN(head.version)}</span>
              </Fact>
              <Fact term={words.facts.state}>
                <WorkflowState active={head.active} />
              </Fact>
              <Fact term={words.facts.category}>
                {shown && categoryOf(shown.definition) ? (
                  <span className="mono-12">{categoryOf(shown.definition)}</span>
                ) : (
                  <span className="text-subtle">{copy.time.empty}</span>
                )}
              </Fact>
              {shown && isRequired(shown.definition) ? (
                <Fact term={words.facts.required}>{words.requiredYes}</Fact>
              ) : null}
              <Fact term={words.facts.steps} last>
                <span className="num">{stepCount(shown?.definition)}</span>
              </Fact>
            </Facts>
            <section aria-label={words.versions}>
              <h2 className="t-section mb-3">{words.versions}</h2>
              <Panel className="overflow-clip">
                <DataRows
                  rows={versions}
                  rowKey={(v) => String(v.version)}
                  columns={columns}
                  rowProps={(v) => ({ 'data-version': String(v.version) })}
                  card={(v) => (
                    <div className="flex min-h-8 items-center gap-2 pr-1 coarse:min-h-11">
                      <span className="t-cell min-w-0 flex-1">
                        <span className="num font-medium">{words.versionN(v.version)}</span>{' '}
                        <span className="text-muted-foreground">
                          <RelTime at={v.createdAt} />
                        </span>
                      </span>
                      {v.version === shown?.version ? (
                        <span className="t-cell mr-2 text-muted-foreground">{words.shown}</span>
                      ) : (
                        <Button variant="ghost" aria-label={words.showFor(v.version)} onClick={() => choose(v.version)}>
                          {words.show}
                        </Button>
                      )}
                    </div>
                  )}
                />
              </Panel>
            </section>
            {shown ? (
              <section aria-label={words.definitionLabel}>
                <Panel className="overflow-clip">
                  <PanelHeader>
                    <h2>{words.definition(shown.version)}</h2>
                    <span className="t-secondary font-normal">{words.readOnly}</span>
                  </PanelHeader>
                  <pre
                    tabIndex={0}
                    aria-label={words.definition(shown.version)}
                    className="mono-12 max-h-[480px] overflow-auto border-t border-border p-4 leading-5"
                  >
                    {definitionText(shown.definition)}
                  </pre>
                </Panel>
              </section>
            ) : null}
          </div>
        )}
      </Region>
    </>
  )
}

/** Notifications → Workflows → one workflow: its current version, every version pushed, and a version's definition. */
export function NotificationsWorkflow() {
  const { key } = useParams({ strict: false }) as { key?: string }
  const wfKey = key ?? ''
  return (
    <NotifyFrame tab="workflows" title={wfKey}>
      {(appId) => <WorkflowDetail appId={appId} wfKey={wfKey} />}
    </NotifyFrame>
  )
}
