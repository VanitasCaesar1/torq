import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { Download, Ellipsis, Tag, Trash2, UserRound } from 'lucide-react'
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import type { DashRelease, Item, ItemResponse } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { AssignDialog, TagDialog } from '@/components/item-dialogs'
import { EraseInstallDialog } from '@/components/report-dialogs'
import { ReportBody } from '@/components/report'
import { LazyBoundary, retryableLazy } from '@/components/lazy-boundary'
import { PanelError, SectionFailed } from '@/components/notices'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { useReleaseActions } from '@/components/release-actions'
import { RelTime } from '@/components/rel-time'
import { Bar } from '@/components/skeletons'
import { ItemState, StateBadge, badgeOf } from '@/components/state-badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Tooltip } from '@/components/ui/tooltip'
import { Skeleton } from '@/components/ui/skeleton'
import { copy } from '@/copy'
import { useItem, useMe, releaseQuery } from '@/lib/api'
import { formatInterval, formatRate, shortId } from '@/lib/format'
import { credentialBlock, rampBlock, type InboxSearch, type useItemWrites } from '@/lib/items'
import { useOnline } from '@/lib/online'
import { useIdleLoad } from '@/lib/idle-load'
import { useIsPhone } from '@/lib/platform'
import { reason as reasonOf } from '@/lib/reason'
import { useReportWrites } from '@/lib/reports'
import { toast } from '@/lib/toast'

type Writes = ReturnType<typeof useItemWrites>

/** "Top errors" loads after the pane has painted: its rows, the map and the symbolication are not in the first load. */
const loadErrorGroups = () => import('@/components/error-groups')
const TopErrors = retryableLazy(() => loadErrorGroups().then((m) => ({ default: m.TopErrors })))

/** The kinds of item whose release's error groups explain it (error-reports.md, "Error groups in the console"). */
const SHOWS_ERRORS: ReadonlySet<string> = new Set(['failure_rate', 'regression', 'new_error_group'])

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

/** A fraction from the checks (0.061) as a percentage (6.1). */
const percentOf = (fraction: number) => fraction * 100

/** The deployment's own item has `appId` `*`. */
export const projectName = (appId: string, names?: ReadonlyMap<string, string>) =>
  appId === '*' ? copy.inbox.deployment : (names?.get(appId) ?? appId)

/** "Failure rate 6.1% (4.3–8.5)": the rate from the check's numbers, or null when the item has none. */
function rateOf(item: Item): { rate: string; interval: string; threshold: string | null } | null {
  const d = item.detail ?? {}
  const rate = num(d.rate)
  const lower = num(d.lower)
  const upper = num(d.upper)
  if (rate === null || lower === null || upper === null) return null
  const threshold = num(d.threshold)
  return {
    rate: formatRate(percentOf(rate)),
    interval: formatInterval(percentOf(lower), percentOf(upper)),
    threshold:
      item.kind === 'failure_rate' && threshold !== null ? `${Math.round(percentOf(threshold) * 10) / 10}%` : null,
  }
}

/**
 * The two-column list of what the check measured, by kind. It doesn't repeat the release block. Terms are 12/16 muted
 * in 140 px; values are 13/20.
 */
function numbersOf(item: Item, names?: ReadonlyMap<string, string>): [string, ReactNode][] {
  const d = item.detail ?? {}
  const t = copy.inbox.terms
  const channel: [string, ReactNode][] =
    item.platform && item.channel
      ? [[t.channel, <span key="c" className="mono-12">{`${item.platform}/${item.channel}`}</span>]]
      : []
  const project: [string, ReactNode] = [t.project, projectName(item.appId, names)]
  const since = (term: string): [string, ReactNode] => [term, <RelTime key="s" at={item.firstAt} />]
  switch (item.kind) {
    case 'failure_rate': {
      const f = num(d.failed)
      const n = num(d.n)
      return [
        ...(f !== null && n !== null
          ? ([
              [
                t.failed,
                <span key="f" className="num">
                  {copy.inbox.failedOf(f, n)}
                </span>,
              ],
            ] as [string, ReactNode][])
          : []),
        [t.window, copy.inbox.window],
        since(t.since),
        ...channel,
        project,
      ]
    }
    case 'regression': {
      const f = num(d.failed)
      const n = num(d.n)
      const previous = d.previous as { rate?: unknown } | undefined
      const before = text(d.previousId)
      return [
        ...(f !== null && n !== null
          ? ([
              [
                t.failed,
                <span key="f" className="num">
                  {copy.inbox.failedOf(f, n)}
                </span>,
              ],
            ] as [string, ReactNode][])
          : []),
        ...(before && typeof previous?.rate === 'number'
          ? ([
              [
                t.previousRate,
                <span key="p" className="num">
                  <Link href={`/r/${before}`} className="mono-12" title={before}>
                    {shortId(before)}
                  </Link>{' '}
                  {formatRate(percentOf(previous.rate))}
                </span>,
              ],
            ] as [string, ReactNode][])
          : []),
        [t.window, copy.inbox.window],
        since(t.opened),
        ...channel,
        project,
      ]
    }
    case 'no_healthy_launches': {
      const downloaded = num(d.downloaded)
      const hours = num(d.hoursLive)
      return [
        ...(downloaded !== null
          ? ([
              [
                t.downloaded,
                <span key="d" className="num">
                  {downloaded}
                </span>,
              ],
            ] as [string, ReactNode][])
          : []),
        [
          t.healthy,
          <span key="h" className="num">
            {0}
          </span>,
        ],
        ...(hours !== null
          ? ([
              [
                t.live,
                <span key="l" className="num">
                  {copy.inbox.hours(hours)}
                </span>,
              ],
            ] as [string, ReactNode][])
          : []),
        since(t.opened),
        ...channel,
        project,
      ]
    }
    case 'server_outdated':
      return [
        [t.deviceSchema, copy.inbox.schema(num(d.deviceSchema))],
        [t.consoleSchema, copy.inbox.schema(num(d.consoleSchema))],
        since(t.opened),
        project,
      ]
    case 'server_keys': {
      const cause = text(d.reason)
      return [
        ...(cause !== null && copy.inbox.serverKeysCause[cause]
          ? ([[t.cause, `${copy.inbox.serverKeysCause[cause]} ${copy.inbox.serverKeysFix}`]] as [string, ReactNode][])
          : []),
        since(t.opened),
        project,
      ]
    }
    case 'rollout_waiting': {
      const percent = num(d.rolloutPercent)
      const hours = num(d.hoursWaiting)
      return [
        ...(percent !== null
          ? ([[t.rollout, <span key="r" className="num">{`${percent}%`}</span>]] as [string, ReactNode][])
          : []),
        ...(hours !== null
          ? ([
              [
                t.waiting,
                <span key="w" className="num">
                  {copy.inbox.hours(hours)}
                </span>,
              ],
            ] as [string, ReactNode][])
          : []),
        since(t.opened),
        ...channel,
        project,
      ]
    }
    case 'new_error_group': {
      const top = (Array.isArray(d.groups) ? d.groups[0] : null) as { reports?: unknown; failed?: unknown } | null
      const reports = num(top?.reports)
      const failed = num(top?.failed)
      return [
        ...(reports !== null
          ? [
              [
                t.reports,
                <span key="r" className="num">
                  {reports}
                </span>,
              ] as [string, ReactNode],
            ]
          : []),
        ...(failed !== null && failed > 0
          ? [
              [
                t.endedUpdate,
                <span key="e" className="num">
                  {failed}
                </span>,
              ] as [string, ReactNode],
            ]
          : []),
        [t.window, copy.inbox.window],
        since(t.opened),
        ...channel,
        project,
      ]
    }
    case 'ramp_held':
    case 'ramp_waiting': {
      const step = num(d.step)
      const of = num(d.of)
      const percent = num(d.percent)
      const launches = num(d.launches)
      const failed = num(d.failed)
      const rate = num(d.rate)
      const lower = num(d.lower)
      const upper = num(d.upper)
      const threshold = num(d.threshold)
      const cap = num(d.cap)
      const other = d.comparison as { label?: unknown; n?: unknown; failed?: unknown } | null | undefined
      const otherN = num(other?.n)
      const otherFailed = num(other?.failed)
      const otherLabel = num(other?.label)
      const row = (term: string, value: string): [string, ReactNode] => [
        term,
        <span key={term} className="num">
          {value}
        </span>,
      ]
      return [
        ...(step !== null && of !== null && percent !== null
          ? [row(t.step, copy.inbox.ramp.stepOf(step, of, percent))]
          : []),
        ...(launches !== null ? [row(t.launches, String(launches))] : []),
        ...(failed !== null && launches !== null ? [row(t.failed, copy.inbox.ramp.failedOf(failed, launches))] : []),
        ...(rate !== null && lower !== null && upper !== null
          ? [
              row(
                t.rate,
                `${formatRate(percentOf(rate))} ${copy.inbox.release.interval(formatInterval(percentOf(lower), percentOf(upper)))}`,
              ),
            ]
          : []),
        ...(threshold !== null ? [row(t.threshold, `${Math.round(percentOf(threshold) * 10) / 10}%`)] : []),
        ...(cap !== null ? [row(t.cap, String(cap))] : []),
        ...(otherN !== null && otherN > 0 && otherFailed !== null
          ? [
              row(
                t.compared,
                copy.inbox.ramp.compared(
                  otherLabel === null ? copy.inbox.release.previous.toLowerCase() : `v${otherLabel}`,
                  formatRate(percentOf(otherFailed / otherN)),
                ),
              ),
            ]
          : []),
        since(t.opened),
        ...channel,
        project,
      ]
    }
    case 'feedback':
      return [since(t.opened), ...channel, project]
    case 'push_credential': {
      const provider = text(d.provider)
      return [
        ...(provider !== null
          ? ([[t.provider, copy.inbox.credential.providers[provider] ?? provider]] as [string, ReactNode][])
          : []),
        since(t.opened),
        project,
      ]
    }
  }
}

function Numbers({ item, names }: { item: Item; names?: ReadonlyMap<string, string> }) {
  return (
    <dl className="mt-6" data-slot="item-numbers">
      {numbersOf(item, names).map(([term, value]) => (
        <div key={term} className="grid min-h-8 grid-cols-[140px_minmax(0,1fr)] items-baseline gap-x-3 py-1">
          <dt className="t-secondary">{term}</dt>
          <dd className="t-cell min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** The detail pane's skeleton: a 22 × 64 badge block, a 16 px bar at 50%, a 12 px bar at 30%, then nothing. */
export function DetailSkeleton() {
  return (
    <div className="p-5 px-6 max-lg:p-0" aria-hidden="true">
      <Skeleton className="h-[22px] w-16" />
      <Bar width="50%" className="mt-3 h-4" />
      <Bar width="30%" className="mt-3" />
    </div>
  )
}

/** The failure-rate stat and its release, with the actions the release's state allows and `Pause rollout…` first. */
function ReleaseBlock({
  item,
  release: current,
  actions,
  loading,
  phone,
}: {
  item: Item
  release: DashRelease | undefined
  actions: ReturnType<typeof useReleaseActions>
  loading: boolean
  phone: boolean
}) {
  const words = copy.inbox.release
  const rate = rateOf(item)
  const release = item.releaseId
  const stat = rate ? (
    phone ? (
      <div className="mt-3">
        <div className="t-stat num">{rate.rate}</div>
        <div className="t-secondary num">
          {rate.threshold
            ? words.belowStat(words.interval(rate.interval), rate.threshold)
            : words.interval(rate.interval)}
        </div>
      </div>
    ) : (
      <div className="t-cell mt-2 flex flex-wrap gap-x-6 gap-y-1">
        <span>
          <span className="text-muted-foreground">{words.failureRate} </span>
          <span className="num font-medium">{rate.rate}</span>{' '}
          <span className="num text-muted-foreground">{words.interval(rate.interval)}</span>
        </span>
        {rate.threshold ? (
          <span>
            <span className="text-muted-foreground">{words.threshold} </span>
            <span className="num">{rate.threshold}</span>
          </span>
        ) : null}
      </div>
    )
  ) : null
  return (
    <div data-slot="release-block" className="mt-5 rounded-6 border border-border bg-muted p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {release ? (
          <Link href={`/r/${release}`} className="mono-12" title={release}>
            {shortId(release)}
          </Link>
        ) : null}
        {current ? <StateBadge state={badgeOf(current.state)} percent={current.rolloutPercent} /> : null}
      </div>
      {stat}
      {loading ? (
        <div className="mt-3 h-8" aria-hidden="true" />
      ) : actions.header ? (
        <div className="mt-3 max-sm:hidden [&>div]:flex-wrap">{actions.header}</div>
      ) : null}
    </div>
  )
}

/**
 * One item. Its header has the severity badge, the number and the state, the title, one line ("Opened 14 min. ago ·
 * Unassigned") and the actions. An alert adds its release block. `?confirm=pause` opens the Pause confirmation for the
 * release once the release is in: it only opens the dialog and changes nothing.
 */
export function ItemDetail({
  appId,
  number,
  search,
  listHref,
  wide,
  names,
  writes,
  onResolved,
}: {
  appId: string
  number: number
  search: Pick<InboxSearch, 'confirm'>
  /** The list this item was opened from, with its view: where an erased report goes back to. */
  listHref: string
  wide: boolean
  names?: ReadonlyMap<string, string>
  writes: Writes
  /** After a Resolve from this pane: the inbox moves its selection on. */
  onResolved: (item: Item) => void
}) {
  const query = useItem(appId, number)
  const data: ItemResponse | undefined = query.data
  const item = data?.item
  const phone = useIsPhone()
  const navigate = useNavigate()
  const me = useMe()
  const online = useOnline()
  const role = me.data?.member?.role ?? 'owner'
  const canWrite = role !== 'viewer'
  const owner = role === 'owner'
  const reports = useReportWrites()
  const [dialog, setDialog] = useState<'assign' | 'tag' | 'erase' | null>(null)
  const menu = useRef<HTMLButtonElement | null>(null)

  const hasRelease = item?.severity === 'alert' && item.releaseId !== null
  const release = useQuery({ ...releaseQuery(item?.releaseId ?? ''), enabled: hasRelease })
  const actions = useReleaseActions(hasRelease ? release.data : undefined)
  const topErrors = item !== undefined && item.releaseId !== null && SHOWS_ERRORS.has(item.kind) ? item : null
  useIdleLoad(loadErrorGroups)

  // `?confirm=pause`: once the release and its channel are in, open Pause (if it can be paused) and drop the parameter.
  const confirmed = useRef(false)
  useEffect(() => {
    if (search.confirm !== 'pause' || confirmed.current || !hasRelease || !actions.basis || !release.data) return
    confirmed.current = true
    if (actions.set?.row.includes('pause') || actions.set?.menu.includes('pause')) actions.open('pause', 'confirm')
    void navigate({
      to: '.',
      search: ((p: object) => ({ ...p, confirm: undefined })) as never,
      replace: true,
    })
  }, [search.confirm, hasRelease, actions, release.data, navigate])

  if (query.isError && !data) {
    if (query.error.status === 404) {
      return (
        <div className="p-5 px-6 max-lg:p-0">
          <Empty level={wide ? 2 : 1} title={copy.inbox.notFound.title}>
            {copy.inbox.notFound.line}
          </Empty>
        </div>
      )
    }
    return (
      <PanelError
        what={copy.errors.what.item}
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    )
  }

  const reason = !online ? copy.errors.offlineTooltip : !canWrite ? copy.inbox.roleTip : undefined
  const blocked = !online || !canWrite
  const key = { appId, number }

  /** Export report: the browser's download is the feedback. A failure is an error toast. */
  const exportReport = () =>
    void reports.exportReport(appId, number).catch((error: unknown) => {
      toast.error(copy.feedback.exportFailed(number, reasonOf(error)))
    })

  const state = (kind: 'acknowledge' | 'resolve' | 'reopen', current: Item) => {
    if (kind === 'acknowledge') writes.acknowledge(key)
    else if (kind === 'reopen') writes.reopen(key)
    else {
      writes.resolve(key)
      onResolved(current)
    }
  }
  const button = (kind: 'acknowledge' | 'resolve' | 'reopen', current: Item, className?: string) => (
    <Tooltip key={kind} content={reason}>
      <Button
        variant="secondary"
        disabled={blocked}
        data-item-action={kind}
        className={className}
        onClick={() => state(kind, current)}
      >
        {copy.inbox[kind]}
      </Button>
    </Tooltip>
  )
  const states = (current: Item, className?: string) =>
    current.state === 'open'
      ? [button('acknowledge', current, className), button('resolve', current, className)]
      : current.state === 'acknowledged'
        ? [button('resolve', current, className)]
        : [button('reopen', current, className)]

  // In the split view the page's own heading is "Inbox"; under 1,024 px the item is the page, so its title is the h1.
  const Title = wide ? 'h2' : 'h1'
  const block = item ? (rampBlock(item) ?? credentialBlock(item)) : null
  const body = item ? (
    <div data-slot="item-detail" className="p-5 px-6 max-lg:p-0">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <StateBadge state={item.severity} />
            <span className="mono-12 text-muted-foreground">{`#${item.number}`}</span>
            <ItemState state={item.state} />
          </div>
          <Title
            id={wide ? undefined : 'page-title'}
            tabIndex={wide ? undefined : -1}
            className="t-section mt-3 line-clamp-2 [text-wrap:balance] outline-none"
          >
            {item.title}
          </Title>
          <p className="t-secondary mt-1">
            {copy.inbox.opened}
            <RelTime at={item.firstAt} />
            {copy.inbox.sep}
            {item.assigneeName ? copy.inbox.assignedTo(item.assigneeName) : copy.inbox.unassigned}
          </p>
        </div>
        <div className="flex flex-none items-center gap-2">
          {wide ? states(item) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={menu}
                variant="secondary"
                size="icon"
                aria-label={copy.inbox.more}
                className="size-8 coarse:size-11"
              >
                <Icon icon={Ellipsis} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {(
                [
                  ['assign', UserRound, copy.inbox.assign],
                  ['tag', Tag, copy.inbox.tag],
                ] as const
              ).map(([id, glyph, label]) => (
                <Tooltip key={id} content={reason} side="left">
                  <DropdownMenuItem
                    aria-disabled={blocked || undefined}
                    className={blocked ? 'text-disabled [&>svg]:text-disabled' : undefined}
                    onSelect={(event) => {
                      if (blocked) return event.preventDefault()
                      setDialog(id)
                    }}
                  >
                    <Icon icon={glyph} />
                    {label}
                  </DropdownMenuItem>
                </Tooltip>
              ))}
              {data?.feedback && owner ? (
                <>
                  <DropdownMenuSeparator />
                  <Tooltip content={!online ? copy.errors.offlineTooltip : undefined} side="left">
                    <DropdownMenuItem
                      aria-disabled={!online || undefined}
                      className={!online ? 'text-disabled [&>svg]:text-disabled' : undefined}
                      onSelect={(event) => {
                        if (!online) return event.preventDefault()
                        exportReport()
                      }}
                    >
                      <Icon icon={Download} />
                      {copy.feedback.menu.export}
                    </DropdownMenuItem>
                  </Tooltip>
                  <Tooltip content={!online ? copy.errors.offlineTooltip : undefined} side="left">
                    <DropdownMenuItem
                      variant="destructive"
                      aria-disabled={!online || undefined}
                      className={!online ? 'text-disabled [&>svg]:text-disabled' : undefined}
                      onSelect={(event) => {
                        if (!online) return event.preventDefault()
                        setDialog('erase')
                      }}
                    >
                      <Icon icon={Trash2} />
                      {copy.feedback.menu.erase}
                    </DropdownMenuItem>
                  </Tooltip>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {hasRelease ? (
        <ReleaseBlock
          item={item}
          release={release.data?.release}
          actions={actions}
          loading={release.isPending}
          phone={phone}
        />
      ) : null}

      {block ? (
        <div data-slot="ramp-item" className="mt-5">
          <p className="t-label">{block.heading}</p>
          {block.sentence ? <p className="t-body mt-1">{block.sentence}</p> : null}
          {block.note ? <p className="t-secondary mt-1">{block.note}</p> : null}
        </div>
      ) : null}

      {data?.feedback ? (
        <ReportBody appId={appId} number={number} report={data.feedback} messages={data.messages} canReply={canWrite} />
      ) : (
        <Numbers item={item} names={names} />
      )}

      {topErrors?.releaseId ? (
        <LazyBoundary
          fallback={(retry) => (
            <div className="mt-6">
              <SectionFailed what={copy.errors.what.errorGroups} retry={retry} />
            </div>
          )}
        >
          <Suspense fallback={<Panel aria-hidden="true" className="mt-6 h-[172px]" />}>
            <TopErrors
              level={wide ? 3 : 2}
              release={{
                id: topErrors.releaseId,
                label: release.data?.release.label ?? null,
                platform: topErrors.platform ?? '',
                channel: topErrors.channel ?? '',
              }}
            />
          </Suspense>
        </LazyBoundary>
      ) : null}

      {!wide ? <div className="mt-6 grid grid-cols-2 gap-3 [&>*]:h-11">{states(item, 'h-11')}</div> : null}
    </div>
  ) : null

  return (
    <>
      <Region ready={item !== undefined} skeleton={<DetailSkeleton />}>
        {body}
      </Region>
      {hasRelease && !wide ? actions.bar : null}
      {actions.layers}
      {item ? (
        <>
          <AssignDialog
            item={item}
            open={dialog === 'assign'}
            onClose={() => setDialog(null)}
            onCloseAutoFocus={() => undefined}
            onAssign={(to) => writes.assign(key, to)}
            key={`assign-${item.number}-${item.assignee ?? ''}`}
          />
          <TagDialog
            item={item}
            tags={data?.tags ?? []}
            open={dialog === 'tag'}
            onClose={() => setDialog(null)}
            onCloseAutoFocus={() => undefined}
            onTag={(add, remove) => writes.tag(key, add, remove)}
            key={`tag-${item.number}-${(data?.tags ?? []).join(',')}`}
          />
          {data?.feedback ? (
            <EraseInstallDialog
              appId={appId}
              projectName={projectName(appId, names)}
              installId={data.feedback.installId}
              open={dialog === 'erase'}
              onClose={() => setDialog(null)}
              onErased={() => {
                // The report is gone: back to the list it was opened from.
                setDialog(null)
                void navigate({ to: listHref as never })
              }}
              onCloseAutoFocus={() => undefined}
            />
          ) : null}
        </>
      ) : null}
    </>
  )
}
