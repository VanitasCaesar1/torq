import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { ChevronDown, ChevronUp, Package, Smartphone, TriangleAlert } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import type { ChannelDaysResponse, DashBinary, ReleaseListItem } from 'torq-protocol'
import { Chart, ChartSkeleton, useChartGroup, type ChartLine } from '@/components/chart/chart'
import { dayLabel } from '@/components/chart/events'
import { ChartPanel, ChartTable } from '@/components/chart/panel'
import { failuresPhrase } from '@/components/channel-rows'
import { CommandChip } from '@/components/command-chip'
import { CopyId } from '@/components/copy-id'
import { StartExperiment } from '@/components/experiment-actions'
import { ArmTag } from '@/components/experiment-badge'
import { PastExperiments, RunningExperiments } from '@/components/experiment-rows'
import { FailureRate } from '@/components/failure-rate'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { PanelError, StaleRow } from '@/components/notices'
import { BackLink, PageHeader } from '@/components/page-header'
import { ChannelRollback } from '@/components/release-actions/channel-rollback'
import { Panel } from '@/components/panel'
import { Region, revealOrder } from '@/components/region'
import { RelTime } from '@/components/rel-time'
import { ReleaseLabel } from '@/components/release-label'
import { SkeletonRows } from '@/components/skeletons'
import { RampTag } from '@/components/ramp-tag'
import { StateBadge, badgeOf } from '@/components/state-badge'
import { Badge } from '@/components/ui/badge'
import { Empty } from '@/components/ui/empty'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { copy } from '@/copy'
import { useBinaries, useChannelDays, useExperiments, useProjects, useReleases, type ChannelKey } from '@/lib/api'
import { sentence } from '@/lib/audit'
import { niceAxis } from '@/lib/chart-math'
import { counts, noCount } from '@/lib/compare'
import { EMPTY, NBSP, formatRate, idWithLabel, shortId } from '@/lib/format'
import { formatDay, formatFull } from '@/lib/time'
import { eventItemHref, itemHref } from '@/lib/items'
import { usePage } from '@/lib/page'
import { rampTag } from '@/lib/ramp-state'
import { useIsPhone } from '@/lib/platform'
import { RANGES, eventsIn, lastDays, parseRange } from '@/lib/series'
import { usePageStatus } from '@/lib/status'
import { cn } from '@/lib/utils'
import { NotFound } from '@/routes/not-found'

type SortKey = 'published' | 'adoption'

function SortHead({
  label,
  active,
  dir,
  onSort,
  align,
  className,
}: {
  label: string
  active: boolean
  dir: 'asc' | 'desc'
  onSort: () => void
  align?: 'right'
  className?: string
}) {
  return (
    <TableHead
      align={align}
      className={cn(className, active && 'text-foreground')}
      aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        onClick={onSort}
        title={copy.channel.sortBy(label)}
        className="group inline-flex items-center gap-1 rounded-4 hover:text-foreground"
      >
        {label}
        <span
          className={
            active ? 'inline-flex' : 'inline-flex opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'
          }
        >
          <Icon icon={active && dir === 'asc' ? ChevronUp : ChevronDown} size={12} />
        </span>
      </button>
    </TableHead>
  )
}

const adoptionOf = (r: ReleaseListItem): number | null =>
  noCount(r.summary, r.createdAt) ? null : r.summary.adoptionPercent

function AdoptionCell({ value }: { value: number | null }) {
  return value === null ? (
    <span className="text-subtle" title={copy.release.noCount}>
      {EMPTY}
    </span>
  ) : (
    <>{formatRate(value)}</>
  )
}

/** The release table: newest first by default; the Store build row is always last. */
function ReleaseTable({
  releases,
  embedded,
  storeVersion,
  activeOnDay,
}: {
  releases: ReleaseListItem[]
  embedded: ReleaseListItem | undefined
  storeVersion: string | null
  activeOnDay: { total: number; embedded: number }
}) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'published', dir: 'desc' })
  const rows = useMemo(() => {
    const list = releases.filter((r) => !r.summary.embedded)
    const sign = sort.dir === 'asc' ? 1 : -1
    return [...list].sort((a, b) =>
      sort.key === 'published' ? sign * (a.seq - b.seq) : sign * ((adoptionOf(a) ?? -1) - (adoptionOf(b) ?? -1)),
    )
  }, [releases, sort])
  const toggle = (key: SortKey) => setSort((s) => ({ key, dir: s.key === key && s.dir === 'desc' ? 'asc' : 'desc' }))
  const c = copy.channel.columns
  const storeShare = activeOnDay.total > 0 ? (activeOnDay.embedded / activeOnDay.total) * 100 : null

  return (
    <>
      <div className="max-sm:hidden">
        <Table className="table-fixed">
          <TableHeader>
            <TableRow className="h-8 hover:bg-transparent">
              <TableHead className="w-[184px]">{c.release}</TableHead>
              <SortHead
                label={c.published}
                className="w-[104px]"
                active={sort.key === 'published'}
                dir={sort.dir}
                onSort={() => toggle('published')}
              />
              <TableHead className="w-[168px]">{c.state}</TableHead>
              <SortHead
                label={c.adoption}
                align="right"
                className="w-[96px]"
                active={sort.key === 'adoption'}
                dir={sort.dir}
                onSort={() => toggle('adoption')}
              />
              <TableHead className="w-[176px]">{copy.projects.columns.failureRate}</TableHead>
              <TableHead className="w-[88px]">{copy.projects.columns.alert}</TableHead>
              <TableHead>{c.message}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell>
                  <span className="inline-flex items-center gap-1.5">
                    <Link href={`/r/${r.id}`} className="mono" title={r.id}>
                      {shortId(r.id)}
                    </Link>
                    <ReleaseLabel label={r.label} size={13} />
                    <CopyId id={r.id} label={`${copy.ids.copyRelease} ${shortId(r.id)}`} />
                  </span>
                </TableCell>
                <TableCell>
                  <RelTime at={r.createdAt} />
                </TableCell>
                <TableCell>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <StateBadge state={badgeOf(r.state)} percent={r.rolloutPercent} />
                    <RampTag ramp={r.ramp} />
                  </span>
                </TableCell>
                <TableCell align="right">
                  <AdoptionCell value={adoptionOf(r)} />
                </TableCell>
                <TableCell>
                  <FailureRate summary={r.summary} />
                </TableCell>
                <TableCell>
                  {r.openAlert ? (
                    <Link
                      href={itemHref({ appId: r.appId, number: r.openAlert.number })}
                      aria-label={copy.channel.alertLabel(r.openAlert.number)}
                      className="inline-flex rounded-4 hover:no-underline"
                    >
                      <Badge tone="crit">
                        <Icon icon={TriangleAlert} size={12} />
                        {copy.state.alert}
                      </Badge>
                    </Link>
                  ) : null}
                </TableCell>
                <TableCell className="text-muted-foreground" title={r.message ?? undefined}>
                  <span className="flex min-w-0 items-center gap-2">
                    <ArmTag experimentId={r.experimentId} name={r.experimentName} className="flex-none" />
                    <span className="truncate-1 min-w-0">{r.message}</span>
                  </span>
                </TableCell>
              </TableRow>
            ))}
            {embedded || storeVersion ? (
              <TableRow>
                <TableCell>
                  <span className="font-medium">{copy.channel.storeBuildOf}</span>
                  {storeVersion ? <span className="mono-12 ml-2 text-muted-foreground">{storeVersion}</span> : null}
                </TableCell>
                <TableCell>
                  <span className="text-subtle">{EMPTY}</span>
                </TableCell>
                <TableCell>
                  <StateBadge state="embedded" />
                </TableCell>
                <TableCell align="right">
                  {storeShare === null ? <span className="text-subtle">{EMPTY}</span> : formatRate(storeShare)}
                </TableCell>
                <TableCell>
                  <span className="text-subtle">{EMPTY}</span>
                </TableCell>
                <TableCell />
                <TableCell />
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>
      <Panel className="overflow-clip sm:hidden">
        <div className="flex flex-col divide-y divide-border">
          {rows.map((r) => {
            const { f, n } = counts(r.summary)
            const none = noCount(r.summary, r.createdAt)
            return (
              <Link key={r.id} href={`/r/${r.id}`} className="block px-4 py-2.5 hover:bg-accent hover:no-underline">
                <span className="flex items-center justify-between gap-2">
                  <span className="mono font-medium">
                    {shortId(r.id)} <ReleaseLabel label={r.label} size={13} className="font-normal" />
                  </span>
                  <StateBadge state={badgeOf(r.state)} percent={r.rolloutPercent} />
                </span>
                {r.experimentId && r.experimentName ? (
                  <span className="mt-1 block">
                    <ArmTag experimentId={r.experimentId} name={r.experimentName} link={false} />
                  </span>
                ) : null}
                {rampTag(r.ramp) ? (
                  <span className="mt-1 block">
                    <RampTag ramp={r.ramp} />
                  </span>
                ) : null}
                <span className="t-secondary num mt-0.5 block">
                  <RelTime at={r.createdAt} /> ·{' '}
                  {[
                    none
                      ? copy.release.noCount
                      : `${formatRate(r.summary.adoptionPercent ?? 0)}${NBSP}${copy.projects.adoptionWord}`,
                    failuresPhrase(f, n),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </Link>
            )
          })}
          {embedded || storeVersion ? (
            <div className="px-4 py-2.5">
              <span className="flex items-center justify-between gap-2">
                <span className="font-medium">{copy.channel.storeBuildOf}</span>
                <StateBadge state="embedded" />
              </span>
              <span className="t-secondary num mt-0.5 block">{storeVersion ?? copy.channel.embeddedLine}</span>
            </div>
          ) : null}
        </div>
      </Panel>
    </>
  )
}

/**
 * The binaries table, or cards under 640 px. A build registered with `torq binaries register` shows before any device
 * launches it: "Not launched yet" with its registration date, and, once launched, a muted "Registered" beside the
 * first launch. `channel` is the page's channel, to tell a build registered for another one.
 */
export function Binaries({
  binaries,
  releases,
  channel,
  now,
}: {
  binaries: DashBinary[]
  releases: ReleaseListItem[]
  channel: string
  /** The clock for times; the console's own gallery fixes it. */
  now?: Date
}) {
  const link = (id: string) => (
    <Link href={`/r/${id}`} className="mono-12" title={id}>
      {shortId(id)}
    </Link>
  )
  const isOtherChannel = (b: DashBinary) =>
    !b.getsNow && b.source === 'registered' && b.channel !== null && b.channel !== channel
  const gets = (b: DashBinary, inline = false): ReactNode => {
    if (isOtherChannel(b) && b.channel !== null) {
      return <span className="text-muted-foreground">{copy.channel.registeredFor(b.channel)}</span>
    }
    if (!b.getsNow) {
      return (
        <span className="text-muted-foreground">
          {inline ? copy.channel.getsStore.toLowerCase() : copy.channel.getsStore}
        </span>
      )
    }
    const release = releases.find((r) => r.id === b.getsNow)
    const percent = release && release.rolloutPercent < 100 ? release.rolloutPercent : null
    const older = releases.find((r) => r.seq < (release?.seq ?? 0) && r.enabled && !r.paused && !r.summary.embedded)
    return (
      <span>
        {link(b.getsNow)}
        {percent === null ? null : (
          <>
            {copy.channel.getsAt(percent)}
            {older ? link(older.id) : copy.channel.getsStore.toLowerCase()}
          </>
        )}
      </span>
    )
  }
  if (binaries.length === 0) {
    return (
      <Panel>
        <Empty icon={Smartphone} title={copy.channel.emptyBinaries}>
          {copy.channel.emptyBinariesLine}
        </Empty>
      </Panel>
    )
  }
  /** The first launch, with a muted "Registered" beside it for a registered build; or "Not launched yet". */
  const firstSeen = (b: DashBinary, card = false): ReactNode => {
    const side = card ? 'ml-1.5' : 'block'
    if (b.firstSeen === null) {
      return (
        <>
          <span className={card ? undefined : 'block'}>{copy.channel.notLaunchedYet}</span>
          {b.registeredAt ? (
            <span className={cn('t-secondary num', side)}>
              {copy.channel.registeredOn(formatDay(new Date(b.registeredAt), now ?? new Date()))}
            </span>
          ) : null}
        </>
      )
    }
    return (
      <>
        <RelTime at={b.firstSeen} now={now} />
        {b.registeredAt ? (
          <span className={cn('t-secondary', side)} title={formatFull(new Date(b.registeredAt))}>
            {copy.channel.registered}
          </span>
        ) : null}
      </>
    )
  }
  /** What the first device reported, for a build with no registered version (reported-bytecode.md). */
  const reported = (b: DashBinary): ReactNode =>
    b.bytecodeVersion === null && typeof b.reportedBytecodeVersion === 'number' ? (
      <span className="t-secondary num block" title={copy.channel.reportedBytecodeTitle}>
        {copy.channel.reportedBytecode(b.reportedBytecodeVersion)}
      </span>
    ) : null
  const c = copy.channel.binaryColumns
  return (
    <>
      <div className="max-sm:hidden">
        <Table className="table-fixed">
          <TableHeader>
            <TableRow className="h-8 hover:bg-transparent">
              <TableHead className="w-[148px]">{c.framework}</TableHead>
              <TableHead className="w-[112px]">{c.version}</TableHead>
              <TableHead className="w-[136px]">{c.firstSeen}</TableHead>
              <TableHead>{c.gets}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {binaries.map((b) => (
              <TableRow key={`${b.frameworkId}/${b.binaryVersion}`}>
                <TableCell>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="mono-12" title={b.frameworkId}>
                      {shortId(b.frameworkId)}
                    </span>
                    <CopyId id={b.frameworkId} label={`${copy.ids.copyFramework} ${shortId(b.frameworkId)}`} />
                  </span>
                </TableCell>
                <TableCell>
                  <span className="mono-12">{b.binaryVersion}</span>
                  {reported(b)}
                </TableCell>
                <TableCell className="text-muted-foreground">{firstSeen(b)}</TableCell>
                <TableCell>{gets(b)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {/* Under 640 px a table is a list of cards: the version, when it was first seen, then what it gets. */}
      <Panel className="overflow-clip sm:hidden">
        <ul className="flex flex-col divide-y divide-border">
          {binaries.map((b) => (
            <li key={`${b.frameworkId}/${b.binaryVersion}`} className="px-4 py-2.5">
              <span className="mono-12 block">{b.binaryVersion}</span>
              {reported(b)}
              <span className="t-secondary mt-0.5 block">
                {b.firstSeen === null ? null : `${c.firstSeen} `}
                {firstSeen(b, true)}
              </span>
              <span className="t-cell mt-1 block">
                {isOtherChannel(b) ? null : `${c.gets} `}
                {gets(b, true)}
              </span>
            </li>
          ))}
        </ul>
      </Panel>
    </>
  )
}

const SLOTS = ['--tq-series-1', '--tq-series-2', '--tq-series-3']

/** Adoption by release: the three newest releases are coloured, older ones add up, the store build is dashed. */
function AdoptionChart({
  appId,
  data,
  releases,
  complete,
  range,
  toggle,
}: {
  toggle: ReactNode
  appId: string
  data: ChannelDaysResponse
  releases: ReleaseListItem[]
  complete: string
  range: number
}) {
  const group = useChartGroup()
  const phone = useIsPhone()
  const model = useMemo(() => {
    const days = lastDays(data.days, range)
    const names = days.map((d) => d.day)
    const real = releases.filter((r) => !r.summary.embedded).sort((a, b) => b.seq - a.seq)
    const coloured = real.slice(0, 3)
    const shareOf = (day: (typeof days)[number], pick: (id: string) => boolean): number | null => {
      const total = Object.values(day.active).reduce((s, v) => s + v, 0)
      if (total === 0) return null
      const mine = Object.entries(day.active)
        .filter(([id]) => pick(id))
        .reduce((s, [, v]) => s + v, 0)
      return (mine / total) * 100
    }
    const lines: ChartLine[] = coloured.map((r, i) => ({
      id: r.id,
      label: shortId(r.id),
      token: SLOTS[i]!,
      values: days.map((d) => shareOf(d, (id) => id === r.id)),
    }))
    const colouredIds = new Set(coloured.map((r) => r.id))
    const olderIds = real.filter((r) => !colouredIds.has(r.id))
    if (olderIds.length > 0) {
      lines.push({
        id: 'older',
        label: copy.channel.olderReleases,
        token: '--tq-series-older',
        values: days.map((d) => shareOf(d, (id) => id !== 'embedded' && !colouredIds.has(id))),
      })
    }
    lines.push({
      id: 'embedded',
      label: copy.channel.storeBuildOf,
      token: '--tq-series-store',
      dash: true,
      values: days.map((d) => shareOf(d, (id) => id === 'embedded')),
    })
    const idx = names.indexOf(complete)
    const labels = lines
      .map((line) => {
        const value = line.values[idx < 0 ? names.length - 1 : idx]
        return value === null || value === undefined
          ? null
          : {
              line: line.id,
              value,
              text: `${line.id === 'older' || line.id === 'embedded' ? line.label : line.label.replace('…', '')} ${formatRate(value)}`,
            }
      })
      .filter((l): l is { line: string; value: number; text: string } => l !== null)
    return { names, lines, labels }
  }, [data, releases, complete, range])

  const events = useMemo(() => eventsIn(data.events, model.names), [data.events, model.names])
  const max = Math.max(1, ...model.lines.flatMap((l) => l.values.filter((v): v is number => v !== null)))
  const axis = niceAxis(max)

  const chart = (
    <>
      <Chart
        id="adoption"
        title={copy.channel.adoptionTitle}
        days={model.names}
        lines={model.lines}
        yMax={axis.top}
        ticks={axis.ticks}
        format={(v) => (v === 0 ? '0' : `${Math.round(v)}%`)}
        events={events}
        group={group}
        laneTabbable
        alertHref={eventItemHref(appId)}
        plotHeight={phone ? 200 : 280}
        endLabels={model.labels}
        stillRow={!phone}
        eventPrefix
        summary={`${copy.channel.adoptionTitle}, ${model.names.length} days`}
      />
      {phone ? (
        <ul className="chart-legend">
          {[...model.labels]
            .sort((a, b) => b.value - a.value)
            .map((label) => {
              const line = model.lines.find((l) => l.id === label.line)!
              return (
                <li key={label.line}>
                  <svg width="16" height="4" aria-hidden="true">
                    <line
                      x1="0"
                      y1="2"
                      x2="16"
                      y2="2"
                      stroke={`var(${line.token})`}
                      strokeWidth="1.5"
                      strokeDasharray={line.dash ? '4 3' : undefined}
                    />
                  </svg>
                  <span>{line.label.replace('…', '')}</span>
                  <b className="num font-medium">{formatRate(label.value)}</b>
                </li>
              )
            })}
          {model.names.length > 1 ? (
            <li>
              <span className="swatch-hatch" aria-hidden="true" />
              <span>{copy.chart.stillArriving}</span>
              <span className="num text-subtle">
                {dayLabel(model.names[Math.max(0, model.names.length - 2)]!)}–
                {dayLabel(model.names[model.names.length - 1]!)}
              </span>
            </li>
          ) : null}
        </ul>
      ) : null}
    </>
  )

  return (
    <ChartPanel
      title={copy.channel.adoptionChart}
      actions={toggle}
      chart={chart}
      table={
        <ChartTable
          days={model.names}
          columns={model.lines.map((l) => ({
            label: l.label,
            values: l.values.map((v) => (v === null ? EMPTY : formatRate(v))),
          }))}
          events={model.names.map((day) =>
            events
              .filter((e) => e.at.slice(0, 10) === day)
              .map((e) => `${e.target ? `${idWithLabel(e.target, e.label)} ` : ''}${sentence(e)}`),
          )}
          truncated={data.eventsTruncated}
        />
      }
    />
  )
}

/** One channel: the release table, the binaries, then the adoption chart. */
export function Channel() {
  const { appId, platform, channel } = useParams({ strict: false }) as ChannelKey
  const key: ChannelKey = { appId, platform, channel }
  const search = useSearch({ strict: false }) as { days?: number }
  const range = parseRange(search.days)
  const navigate = useNavigate()
  const projects = useProjects()
  const releases = useReleases(key)
  const binaries = useBinaries(key)
  const days = useChannelDays(key)
  const experiments = useExperiments(key)
  const status = usePageStatus([releases, binaries, days])
  const name = `${platform}/${channel}`
  usePage(name)

  const project = projects.data?.projects.find((p) => p.appId === appId)
  const known = project?.channels.some((c) => c.platform === platform && c.channel === channel)
  if (projects.data && !known) return <NotFound />

  const list = releases.data?.releases ?? []
  const embedded = list.find((r) => r.summary.embedded)
  // Start needs releases; a channel with none shows only its empty state's action. The box is held while they load.
  const startable = releases.data === undefined || list.some((r) => !r.summary.embedded)
  // Only reported rows: a registered build has no devices on the Store build row yet.
  const newestBinary = [...(binaries.data?.binaries ?? [])]
    .filter((b): b is typeof b & { firstSeen: string } => b.source === 'reported' && b.firstSeen !== null)
    .sort((a, b) => b.firstSeen.localeCompare(a.firstSeen))[0]
  const [r0, r1, r2] = revealOrder([
    // The experiments arrive with the table, so the row above it doesn't push it down.
    (releases.data !== undefined || releases.isError) && (experiments.data !== undefined || experiments.isError),
    binaries.data !== undefined || binaries.isError,
    days.data !== undefined || days.isError,
  ]) as [boolean, boolean, boolean]

  const toggle = (
    <ToggleGroup
      aria-label={copy.release.range}
      value={String(range)}
      onValueChange={(v) =>
        void navigate({ to: '.', search: ((p: object) => ({ ...p, days: Number(v) })) as never, replace: true })
      }
    >
      {RANGES.map((r) => (
        <ToggleGroupItem key={r} value={String(r)}>
          {copy.release.rangeDays(r)}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )

  return (
    <>
      <BackLink href={`/p/${appId}`} label={project?.name ?? appId} />
      <PageHeader
        title={<span className="mono-title">{name}</span>}
        actions={
          <>
            <StartExperiment channel={key} className="max-sm:hidden" />
            <ChannelRollback channel={key} />
          </>
        }
      />
      {startable ? (
        <div className="-mt-3 mb-6 min-h-8 sm:hidden coarse:min-h-11">
          <StartExperiment channel={key} className="w-full" />
        </div>
      ) : null}
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}

      <Region
        ready={r0}
        skeleton={
          <Panel>
            <SkeletonRows />
          </Panel>
        }
        data-stable="releases"
      >
        {releases.isError && !releases.data ? (
          <Panel>
            <PanelError
              what={copy.errors.what.releases}
              error={releases.error}
              onRetry={() => void releases.refetch()}
              retrying={releases.isFetching}
            />
          </Panel>
        ) : list.length === 0 ? (
          <Panel>
            <Empty
              level={2}
              icon={Package}
              title={copy.empty.channel.title}
              action={<CommandChip command={copy.commands.publish} />}
            >
              {copy.empty.channel.line}
            </Empty>
          </Panel>
        ) : (
          <>
            <RunningExperiments experiments={experiments.data?.experiments ?? []} />
            <ReleaseTable
              releases={list}
              embedded={embedded}
              storeVersion={newestBinary?.binaryVersion ?? null}
              activeOnDay={releases.data!.activeOnDay}
            />
            <PastExperiments experiments={experiments.data?.experiments ?? []} />
          </>
        )}
      </Region>

      <section className="mt-8">
        <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.channel.binaries}</h2>
        <Region
          ready={r1}
          above={r0}
          skeleton={
            <Panel>
              <SkeletonRows rows={3} height={40} />
            </Panel>
          }
        >
          {binaries.isError && !binaries.data ? (
            <Panel>
              <PanelError
                what={copy.errors.what.binaries}
                error={binaries.error}
                onRetry={() => void binaries.refetch()}
                retrying={binaries.isFetching}
              />
            </Panel>
          ) : (
            <Binaries binaries={binaries.data?.binaries ?? []} releases={list} channel={channel} />
          )}
        </Region>
      </section>

      <section className="mt-8">
        <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.channel.adoptionTitle}</h2>
        <Region
          ready={r2}
          above={r1}
          skeleton={
            <Panel className="p-4">
              <ChartSkeleton plotHeight={280} right={120} />
              <div className="mt-2 h-7" />
            </Panel>
          }
          data-stable="adoption"
        >
          {days.isError && !days.data ? (
            <Panel>
              <PanelError
                what={copy.errors.what.activity}
                error={days.error}
                onRetry={() => void days.refetch()}
                retrying={days.isFetching}
              />
            </Panel>
          ) : days.data ? (
            <AdoptionChart
              appId={appId}
              data={days.data}
              releases={list}
              complete={releases.data?.activeOnDay.day ?? ''}
              range={range}
              toggle={toggle}
            />
          ) : null}
        </Region>
      </section>
    </>
  )
}
