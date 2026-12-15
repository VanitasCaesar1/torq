import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { ChevronRight, TriangleAlert } from 'lucide-react'
import { Suspense, useMemo, type ReactNode } from 'react'
import type { ReleaseResponse } from 'torq-protocol'
import { Chart, ChartSkeleton, useChartGroup, type ChartLine, type ChartProps } from '@/components/chart/chart'
import { dayLabel } from '@/components/chart/events'
import { ChartPanel, ChartTable } from '@/components/chart/panel'
import { BarList } from '@/components/bar-list'
import { ArmTag } from '@/components/experiment-badge'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { LazyBoundary, retryableLazy } from '@/components/lazy-boundary'
import { PanelError, SectionFailed, StaleRow } from '@/components/notices'
import { BackLink, PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { useReleaseActions } from '@/components/release-actions'
import { Region, revealOrder } from '@/components/region'
import { RelTime } from '@/components/rel-time'
import { ReleaseLabel } from '@/components/release-label'
import { RolloutMeter } from '@/components/rollout-meter'
import { Bar } from '@/components/skeletons'
import { Skeleton } from '@/components/ui/skeleton'
import { StateBadge, badgeOf } from '@/components/state-badge'
import { Tile } from '@/components/tile'
import { Badge } from '@/components/ui/badge'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { copy } from '@/copy'
import { useAudit, useMe, useRampEnded, useRelease } from '@/lib/api'
import { eventKind, sentence, whoText } from '@/lib/audit'
import { compare, counts, noCount, rateOf, MIN_SAMPLE } from '@/lib/compare'
import { DEFAULT_THRESHOLD, failureAxis, niceAxis } from '@/lib/chart-math'
import { EMPTY, formatInt, formatInterval, formatRate, shortId } from '@/lib/format'
import { useIdleLoad } from '@/lib/idle-load'
import { eventItemHref, useInboxItems } from '@/lib/items'
import { usePage } from '@/lib/page'
import { RANGES, dayRate, eventsIn, lastDays, parseRange, reasonShares, rejectedShares } from '@/lib/series'
import { usePageStatus } from '@/lib/status'
import { NotFound } from '@/routes/not-found'

/**
 * The Ramp panel loads after the page has painted (`useIdleLoad`), with the dialogs: its view model and the ramp maths
 * it uses aren't needed for the first paint, and the console's size budget counts the first load.
 */
const loadRampSection = () => import('@/components/ramp-section')
const RampSection = retryableLazy(() => loadRampSection().then((m) => ({ default: m.RampSection })))

/**
 * The Errors section loads the same way: its groups, rows, map and dialogs come after the first paint, because the
 * release route sits close to the size budget. Its place is held meanwhile.
 */
const loadErrorGroups = () => import('@/components/error-groups')
const ErrorGroupsSection = retryableLazy(() => loadErrorGroups().then((m) => ({ default: m.ErrorGroupsSection })))

/** `6.1` and `%`: a tile's number and its unit, from one measured rate. */
const splitRate = (percent: number): [string, string] => {
  const text = formatRate(percent)
  return [text.slice(0, -1), '%']
}

const bytes = (size: number) =>
  size >= 1_048_576 ? `${(size / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`

function PreviousLink({ id }: { id: string }) {
  return (
    <Link href={`/r/${id}`} className="mono-12" title={id}>
      {shortId(id)}
    </Link>
  )
}

/** The Failure rate tile's fourth line: in words, never in a state colour. */
function ComparisonLine({ data }: { data: ReleaseResponse }) {
  const { sentence: s } = compare(data.summary, data.previous)
  const words = copy.release.comparison
  if (s.kind === 'none') return null
  const link = <PreviousLink id={s.id} />
  const before = data.previous ? counts(data.previous.summary) : { f: 0, n: 0 }
  const beforeBand = rateOf(before.f, before.n)
  const cls = 't-secondary mt-1 [text-wrap:balance]'
  if (s.kind === 'same') {
    return (
      <p className={cls}>
        {words.same}
        {link}
      </p>
    )
  }
  if (s.kind === 'too-few') {
    return (
      <p className={cls}>
        {words.tooFewBefore}
        {link}
        {words.tooFewAfter}
      </p>
    )
  }
  const lead = s.tiny ? words.tiny : s.points.toFixed(1)
  const rest = s.kind === 'higher' ? words.higher : words.lower
  return (
    <p
      className={cls}
      aria-label={words.aria(
        `${lead}${rest}`.replace(/ than $/, '').replace(/ points/, ' points'),
        shortId(s.id).replace('…', ''),
        beforeBand ? formatRate(beforeBand.rate) : EMPTY,
        before.f,
        before.n,
      )}
    >
      <span className="num font-medium text-foreground">{lead}</span>
      {rest}
      {link}
    </p>
  )
}

function Tiles({ data }: { data: ReleaseResponse }) {
  const { summary, release } = data
  const none = noCount(summary, release.createdAt)
  const { f, n } = counts(summary)
  const band = rateOf(f, n)
  const small = n > 0 && n < MIN_SAMPLE
  const dayActive = data.days.find((d) => d.day === summary.adoptionDay)?.active ?? 0
  const alert = data.openAlert
  const tone = release.state === 'paused' ? 'warn' : release.state === 'stopped' ? 'stopped' : 'live'
  const [rate, unit] = band ? splitRate(band.rate) : ['', '%']
  const quiet = 'font-normal text-subtle'
  return (
    <div className="tiles has-cmp grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
      <Tile
        className="min-h-[128px] sm:min-h-[116px]"
        label={copy.release.tiles.rollout}
        value={formatInt(release.rolloutPercent)}
        unit="%"
        fact={
          <RolloutMeter
            percent={release.rolloutPercent}
            tone={tone}
            label={copy.release.tiles.rollout}
            className="mt-3"
          />
        }
      />
      <Tile
        className="min-h-[128px] sm:min-h-[116px]"
        label={copy.release.tiles.adoption}
        value={none ? <span className={quiet}>{EMPTY}</span> : formatRate(summary.adoptionPercent ?? 0).slice(0, -1)}
        unit={none ? undefined : '%'}
        fact={none ? copy.release.noCount : copy.release.adoptionFact(dayLabel(summary.adoptionDay))}
      />
      <Tile
        label={copy.release.tiles.failureRate}
        className="min-h-[152px] sm:min-h-[134px]"
        value={n === 0 ? <span className={quiet}>{EMPTY}</span> : small ? copy.release.smallSampleValue(f, n) : rate}
        unit={n === 0 || small ? undefined : unit}
        fact={
          n === 0
            ? copy.release.noCount
            : small
              ? copy.release.smallSample
              : band
                ? copy.release.intervalFact(formatInterval(band.lower, band.upper))
                : undefined
        }
        badge={
          alert ? (
            <Badge tone="crit">
              <Icon icon={TriangleAlert} size={12} />
              {copy.state.alert}
            </Badge>
          ) : undefined
        }
      >
        <ComparisonLine data={data} />
      </Tile>
      <Tile
        className="min-h-[152px] sm:min-h-[116px]"
        label={copy.release.tiles.activeDevices}
        value={none ? <span className={quiet}>{EMPTY}</span> : formatInt(dayActive)}
        fact={none ? copy.release.noCount : copy.release.activeFact(dayLabel(summary.adoptionDay))}
      />
    </div>
  )
}

function TilesSkeleton() {
  return (
    <div className="tiles has-cmp grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4" aria-hidden="true">
      {copy.release.tiles &&
        Object.values(copy.release.tiles).map((label, i) => (
          <Panel
            key={label}
            className={
              i === 2 ? 'min-h-[152px] p-3 sm:min-h-[134px] sm:p-4' : 'min-h-[128px] p-3 sm:min-h-[116px] sm:p-4'
            }
          >
            <div className="t-label text-muted-foreground">{label}</div>
            <Bar width={64} className="mt-3 h-6" />
            <Bar width="70%" className="mt-3" />
          </Panel>
        ))}
    </div>
  )
}

const series = (data: ReleaseResponse, range: number) => {
  const days = lastDays(data.days, range)
  return { days, names: days.map((d) => d.day) }
}

function Activity({ data, range, threshold }: { data: ReleaseResponse; range: number; threshold: number | null }) {
  const group = useChartGroup()
  const { days, names } = useMemo(() => series(data, range), [data, range])
  const rates = useMemo(() => days.map(dayRate), [days])
  const events = useMemo(() => eventsIn(data.events, names).filter((e) => eventKind(e) !== null), [data.events, names])
  const { line } = useMemo(() => compare(data.summary, data.previous), [data])
  const axis = useMemo(
    () =>
      failureAxis({
        threshold,
        rates: rates.map((r) => r.rate ?? 0),
        uppers: rates.map((r) => r.upper ?? 0),
        previous: line?.rate ?? null,
      }),
    [rates, threshold, line],
  )
  const last = days[days.length - 1]

  // Before the release was published there is nothing to draw: a flat line at zero would say it ran.
  const born = data.release.createdAt.slice(0, 10)
  const defs: { id: string; title: string; token: string; values: (number | null)[]; label: string }[] = [
    {
      id: 'downloads',
      title: copy.release.charts.downloads,
      token: '--tq-series-1',
      values: days.map((d) => (d.day < born ? null : d.downloaded)),
      label: copy.release.seriesNames.downloads,
    },
    {
      id: 'healthy',
      title: copy.release.charts.healthy,
      token: '--tq-series-1',
      values: days.map((d) => (d.day < born ? null : d.applied)),
      label: copy.release.seriesNames.healthy,
    },
    {
      id: 'active',
      title: copy.release.charts.active,
      token: '--tq-series-1',
      values: days.map((d) => (d.day < born ? null : d.active)),
      label: copy.release.seriesNames.active,
    },
  ]

  const eventsByDay = (): string[][] =>
    names.map((day) => events.filter((e) => e.at.slice(0, 10) === day).map(sentence))
  const mk = (
    extra: Pick<ChartProps, 'id' | 'title' | 'lines' | 'yMax' | 'ticks' | 'format' | 'summary'> & Partial<ChartProps>,
    first: boolean,
  ) => (
    <Chart
      days={names}
      events={events}
      group={group}
      laneTabbable={first}
      alertHref={eventItemHref(data.release.appId)}
      {...extra}
    />
  )

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {defs.map((def, index) => {
        const max = Math.max(1, ...def.values.filter((v): v is number => v !== null))
        const nice = niceAxis(max)
        const chartLine: ChartLine = { id: def.id, label: def.label, token: def.token, values: def.values }
        const latest = def.values[def.values.length - 1]
        return (
          <ChartPanel
            key={def.id}
            title={def.title}
            chart={mk(
              {
                id: def.id,
                title: def.title,
                lines: [chartLine],
                yMax: nice.top,
                ticks: nice.ticks,
                format: formatInt,
                summary: copy.chart.summary(
                  def.title,
                  names.length,
                  latest === null || latest === undefined ? EMPTY : formatInt(latest),
                ),
              },
              index === 0,
            )}
            table={
              <ChartTable
                days={names}
                columns={[{ label: def.label, values: def.values.map((v) => (v === null ? EMPTY : formatInt(v))) }]}
                events={eventsByDay()}
                truncated={data.eventsTruncated}
              />
            }
          />
        )
      })}
      <ChartPanel
        title={copy.release.charts.failureRate}
        keys={
          <>
            {line ? (
              <Link
                href={`/r/${line.id}`}
                className="chart-key"
                data-kind="previous"
                title={copy.chart.previousTip(
                  formatRate(line.rate),
                  formatInterval(line.lower, line.upper),
                  formatInt(line.f),
                  formatInt(line.n),
                )}
              >
                <svg width="12" height="2" aria-hidden="true">
                  <line x1="0" y1="1" x2="12" y2="1" stroke="var(--tq-series-older)" strokeWidth="1" />
                </svg>
                {copy.chart.previousKey(shortId(line.id).replace('…', ''), formatRate(line.rate))}
              </Link>
            ) : null}
            {threshold !== null ? (
              <span className="chart-key" data-kind="threshold">
                <svg width="12" height="2" aria-hidden="true">
                  <line
                    x1="0"
                    y1="1"
                    x2="12"
                    y2="1"
                    stroke="var(--tq-threshold)"
                    strokeWidth="1"
                    strokeDasharray="2 3"
                  />
                </svg>
                {copy.chart.thresholdKey(String(threshold))}
              </span>
            ) : null}
          </>
        }
        chart={mk(
          {
            id: 'failure',
            title: copy.release.charts.failureRate,
            lines: [
              {
                id: 'failure',
                label: copy.release.seriesNames.failureRate,
                token: '--tq-series-1',
                values: rates.map((r) => r.rate),
              },
            ],
            band: { lower: rates.map((r) => r.lower), upper: rates.map((r) => r.upper) },
            yMax: axis.max,
            ticks: axis.ticks,
            format: (v) => (v === 0 ? '0' : `${formatInt(v)}%`),
            references: [
              ...(line ? [{ kind: 'previous' as const, value: line.rate }] : []),
              ...(threshold !== null ? [{ kind: 'threshold' as const, value: threshold }] : []),
            ],
            sampleSizes: rates.map((r) => r.n),
            summary: copy.chart.summary(
              copy.release.charts.failureRate,
              names.length,
              last ? (dayRate(last).rate === null ? EMPTY : formatRate(dayRate(last).rate!)) : EMPTY,
            ),
          },
          false,
        )}
        table={
          <ChartTable
            days={names}
            columns={[
              {
                label: copy.release.seriesNames.failureRate,
                values: rates.map((r) => (r.rate === null ? EMPTY : formatRate(r.rate))),
              },
              {
                label: '95% interval',
                values: rates.map((r) =>
                  r.lower === null || r.upper === null ? EMPTY : formatInterval(r.lower, r.upper),
                ),
              },
              { label: 'n', values: rates.map((r) => formatInt(r.n)) },
            ]}
            events={eventsByDay()}
            truncated={data.eventsTruncated}
            caption={
              line
                ? copy.chart.previousCaption(
                    shortId(line.id).replace('…', ''),
                    formatRate(line.rate),
                    formatInterval(line.lower, line.upper),
                    formatInt(line.f),
                    formatInt(line.n),
                  )
                : undefined
            }
          />
        }
      />
    </div>
  )
}

function ChartsSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" aria-hidden="true">
      {Object.values(copy.release.charts).map((title) => (
        <Panel key={title} className="p-4">
          <div className="chart-head">
            <h3 className="t-button">{title}</h3>
          </div>
          <ChartSkeleton />
          <div className="mt-2 h-7" />
        </Panel>
      ))}
    </div>
  )
}

function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-8">
      <div className="mb-3 flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="t-section">{title}</h2>
        {actions ? <div className="max-sm:w-full">{actions}</div> : null}
      </div>
      {children}
    </section>
  )
}

function ReasonsPanel({ data, range }: { data: ReleaseResponse; range: number }) {
  const items = reasonShares(lastDays(data.days, range))
  return (
    <Panel className="p-4">
      {items.length === 0 ? (
        <p className="t-cell text-muted-foreground">{copy.release.noFailures}</p>
      ) : (
        <BarList
          label={copy.release.failureReasons}
          items={items.map((i) => ({ label: i.reason, count: i.count, share: i.share }))}
        />
      )}
    </Panel>
  )
}

/** Rejected launch answers, in their own list with their own shares. Left out when the range has none. */
function RejectedPanel({ data, range }: { data: ReleaseResponse; range: number }) {
  const items = rejectedShares(lastDays(data.days, range))
  if (items.length === 0) return null
  return (
    <section className="mt-8">
      <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.release.rejectedAnswers}</h2>
      <Panel className="p-4">
        <BarList
          label={copy.release.rejectedAnswers}
          items={items.map((i) => ({
            label: copy.release.rejectedReasons[i.reason] ?? i.reason,
            count: i.count,
            share: i.share,
          }))}
        />
      </Panel>
    </section>
  )
}

function AuditPanel({ audit }: { audit: ReturnType<typeof useAudit> }) {
  const entries = audit.data?.entries ?? []
  return (
    <Panel className="overflow-clip" aria-busy={audit.isPending || undefined}>
      {audit.isPending ? (
        <div aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="flex h-9 items-center gap-3 border-b border-border px-4 last:border-0">
              <Bar width="40%" />
              <Bar width="16%" />
            </div>
          ))}
        </div>
      ) : audit.isError ? (
        <PanelError
          what={copy.errors.what.audit}
          error={audit.error}
          onRetry={() => void audit.refetch()}
          retrying={audit.isFetching}
        />
      ) : entries.length === 0 ? (
        <p className="t-cell p-4 text-muted-foreground">{copy.audit.empty}</p>
      ) : (
        <ul>
          {entries.map((entry) => {
            const who = whoText(entry)
            const machine =
              entry.actor.startsWith('pat:') || entry.actor.startsWith('svc:') || entry.actor === 'admin-token'
            return (
              <li key={entry.id} className="flex h-9 items-center gap-3 border-b border-border px-4 last:border-0">
                <span className="t-cell min-w-0 shrink-0 truncate-1">{sentence(entry)}</span>
                <span className={`${machine ? 'mono-12' : 't-cell'} min-w-0 truncate-1 text-muted-foreground`}>
                  {who}
                </span>
                <span className="t-cell ml-auto flex-none whitespace-nowrap text-muted-foreground">
                  <RelTime at={entry.at} />
                </span>
              </li>
            )
          })}
        </ul>
      )}
    </Panel>
  )
}

function Details({ data }: { data: ReleaseResponse }) {
  const { release } = data
  let key: string | null = null
  let framework = 'nitro-ui'
  try {
    const manifest = JSON.parse(release.manifest) as { keyId?: string; framework?: string }
    key = manifest.keyId ?? null
    framework = manifest.framework ?? framework
  } catch {
    key = null
  }
  const terms = copy.release.detailTerms
  const rows: [string, ReactNode][] = [
    [terms.size, bytes(release.bundleSize)],
    [
      terms.key,
      key ? (
        <span className="mono" title={key}>
          {shortId(key)}
        </span>
      ) : (
        EMPTY
      ),
    ],
    [terms.frameworkName, copy.release.frameworkNames[framework] ?? framework],
    [
      terms.framework,
      <span key="f" className="mono" title={release.frameworkId}>
        {shortId(release.frameworkId)}
      </span>,
    ],
    // Null when the bundle has no Hermes header the server could read.
    [
      terms.bytecode,
      typeof data.bytecodeVersion === 'number' ? (
        <span key="b" className="mono">
          {data.bytecodeVersion}
        </span>
      ) : (
        <span key="b" className="text-subtle">
          {EMPTY}
        </span>
      ),
    ],
    // The gzip size of the stored map: it is what a download costs.
    [
      terms.sourceMap,
      data.sourceMap ? (
        bytes(data.sourceMap.bytes)
      ) : (
        <span key="s" className="text-subtle">
          {copy.release.noSourceMap}
        </span>
      ),
    ],
    [
      terms.message,
      release.message ?? (
        <span key="m" className="text-subtle">
          {EMPTY}
        </span>
      ),
    ],
  ]
  return (
    <Panel className="overflow-clip">
      <dl>
        {rows.map(([term, value]) => (
          <div
            key={term}
            className="t-cell grid min-h-9 grid-cols-[120px_minmax(0,1fr)] items-center gap-3 border-b border-border px-4 py-1.5 last:border-0 sm:grid-cols-[172px_minmax(0,1fr)]"
          >
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  )
}

/** One release: the header, the open alert, four tiles, the charts, the failure reasons, the audit and the details. */
export function Release() {
  const { releaseId } = useParams({ strict: false }) as { releaseId: string }
  const search = useSearch({ strict: false }) as { days?: number }
  const range = parseRange(search.days)
  const navigate = useNavigate()
  const query = useRelease(releaseId)
  const me = useMe()
  const audit = useAudit(releaseId)
  const rampEnded = useRampEnded(releaseId, Boolean(query.data?.release.ramp?.endedAt))
  const actions = useReleaseActions(query.data)
  useIdleLoad(loadRampSection)
  useIdleLoad(loadErrorGroups)
  const status = usePageStatus([query])
  const data = query.data
  const channel = data ? `${data.release.platform}/${data.release.channel}` : ''
  usePage(data ? `${shortId(releaseId)} · ${channel}` : shortId(releaseId))

  if (query.isError && query.error.status === 404) return <NotFound />

  // `release.created` is the oldest row, so it is only here while the release has five rows or fewer.
  const created = audit.data?.entries.find((e) => e.action === 'release.created')
  // `/v1/dash/me` gives the failure-rate threshold as a fraction (0.05); the chart works in percent (5). While the
  // list is empty the line is at 5%. Until the session has answered there is no line to draw.
  const fraction = me.data?.thresholds.find((t) => t.kind === 'failure_rate')?.threshold ?? null
  const threshold = !me.data ? null : fraction === null ? DEFAULT_THRESHOLD : Math.round(fraction * 10000) / 100
  // While the release loads, the inbox lists the top bar already holds may know of its open alert. Then the strip's
  // place is kept, so the tiles don't move when it arrives (dashboard.md: reserved "when the cache knows of an alert").
  // `enabled: false` reads the cache and sends nothing.
  const alertKnown = useInboxItems('alerts', undefined, false).items.some((i) => i.releaseId === releaseId)
  const [r0, r1, r2] = revealOrder([data !== undefined, data !== undefined, data !== undefined]) as [
    boolean,
    boolean,
    boolean,
  ]

  const toggle = (
    <ToggleGroup
      className="max-sm:flex max-sm:w-full"
      aria-label={copy.release.range}
      value={String(range)}
      onValueChange={(v) =>
        void navigate({ to: '.', search: ((p: object) => ({ ...p, days: Number(v) })) as never, replace: true })
      }
    >
      {RANGES.map((r) => (
        <ToggleGroupItem key={r} value={String(r)} className="max-sm:flex-1">
          {copy.release.rangeDays(r)}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )

  return (
    <>
      <BackLink
        href={data ? `/p/${data.release.appId}/${data.release.platform}/${data.release.channel}` : '/'}
        label={channel || copy.nav.projects}
      />
      <PageHeader
        title={
          <>
            <span>{copy.release.title}</span>
            <span className="mono-title" title={releaseId}>
              {shortId(releaseId)}
            </span>
            <ReleaseLabel label={data?.release.label} size="title" />
            {data ? <StateBadge state={badgeOf(data.release.state)} percent={data.release.rolloutPercent} /> : null}
            {data ? <ArmTag experimentId={data.release.experimentId} name={data.release.experimentName} /> : null}
          </>
        }
        actions={actions.header}
        // The header's buttons are 32 px high (44 under a coarse pointer), taller than the title, so the row holds that
        // height while the release loads and its buttons are not there yet.
        className="sm:min-h-8 sm:coarse:min-h-11"
      />
      {data ? (
        <p className="t-cell -mt-6 mb-6 flex h-5 items-center justify-between gap-3 text-muted-foreground">
          <span className="min-w-0 truncate-1">
            {copy.release.published}
            <RelTime at={data.release.createdAt} />
            {created ? (
              <>
                {copy.release.publishedBy}
                {/* Top-aligned: a mono box on the baseline can stand 1 px out of Inter's 20 px line (it did on Linux),
                  which would grow this line past the 20 px its placeholder holds. */}
                <span className={created.actor.startsWith('user:') ? '' : 'mono-12 align-top'}>{whoText(created)}</span>
              </>
            ) : null}
          </span>
          {data.previous ? (
            <Link href={`/compare/${data.release.id}/${data.previous.id}`} className="t-cell flex-none text-link">
              {copy.compare.open}
            </Link>
          ) : null}
        </p>
      ) : query.isError ? null : (
        <div className="-mt-6 mb-6 h-5" />
      )}
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}

      {data?.openAlert ? (
        <Link
          href={`/inbox/${data.release.appId}/${data.openAlert.number}`}
          className="t-cell mb-4 flex h-11 items-center gap-2 rounded-10 border border-crit-border bg-crit-tint px-4 text-crit-text hover:no-underline"
        >
          <Icon icon={TriangleAlert} className="text-crit-icon" />
          <span className="min-w-0 flex-1 truncate-1">{copy.release.alertStrip(data.openAlert.number)}</span>
          <span className="flex-none text-muted-foreground">
            {copy.release.alertOpen}
            {copy.release.alertAge}
            <RelTime at={data.openAlert.openedAt} bare />
          </span>
          <Icon icon={ChevronRight} className="flex-none text-muted-foreground" />
        </Link>
      ) : !data && alertKnown ? (
        <Skeleton data-slot="alert-strip-skeleton" className="mb-4 block h-11 rounded-10" />
      ) : null}

      <Region ready={query.isError || r0} skeleton={<TilesSkeleton />} data-stable="tiles">
        {query.isError && !data ? (
          <Panel>
            <PanelError
              what={copy.errors.what.release}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </Panel>
        ) : data ? (
          <Tiles data={data} />
        ) : null}
      </Region>

      {data?.release.ramp ? (
        <Section title={copy.ramp.title}>
          <LazyBoundary fallback={(retry) => <SectionFailed what={copy.errors.what.ramp} retry={retry} />}>
            <Suspense fallback={<Panel aria-hidden="true" className="h-[88px]" />}>
              <RampSection
                ramp={data.release.ramp}
                release={data.release}
                basis={actions.basis}
                entries={[...(rampEnded.data?.entries ?? []), ...(audit.data?.entries ?? [])]}
                me={me.data?.member ?? null}
              />
            </Suspense>
          </LazyBoundary>
        </Section>
      ) : null}

      {data || !query.isError ? (
        <Section title={copy.release.activity} actions={toggle}>
          <Region ready={r1} above={r0} skeleton={<ChartsSkeleton />} data-stable="charts">
            {data ? <Activity data={data} range={range} threshold={threshold} /> : null}
          </Region>
        </Section>
      ) : null}

      {data ? (
        <div className="mt-8 grid grid-cols-1 gap-x-4 gap-y-8 lg:grid-cols-2">
          <section>
            <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.release.failureReasons}</h2>
            <Region ready={r2} above={r1} skeleton={<Panel className="h-[88px]" />}>
              <ReasonsPanel data={data} range={range} />
              <RejectedPanel data={data} range={range} />
            </Region>
          </section>
          <section>
            <div className="mb-3 flex min-h-7 items-center justify-between">
              <h2 className="t-section">{copy.release.audit}</h2>
              <Link href={`/settings/audit?target=${releaseId}`} className="t-cell text-link">
                {copy.release.viewAll}
              </Link>
            </div>
            <AuditPanel audit={audit} />
          </section>
        </div>
      ) : null}

      {data ? (
        <LazyBoundary
          fallback={(retry) => (
            <section id="errors" className="mt-8">
              <div className="mb-3 flex min-h-8 items-center coarse:min-h-11">
                <h2 className="t-section">{copy.errorGroups.title}</h2>
              </div>
              <SectionFailed what={copy.errors.what.errorGroups} retry={retry} />
            </section>
          )}
        >
          <Suspense
            fallback={
              <section id="errors" className="mt-8" aria-hidden="true">
                <div className="mb-3 flex min-h-8 items-center coarse:min-h-11">
                  <h2 className="t-section">{copy.errorGroups.title}</h2>
                </div>
                <Panel className="h-[172px]" />
              </section>
            }
          >
            <ErrorGroupsSection
              release={{
                id: data.release.id,
                label: data.release.label,
                platform: data.release.platform,
                channel: data.release.channel,
              }}
              hasMap={data.sourceMap !== null}
              totalErrors={data.days.reduce((sum, d) => sum + d.jsError, 0)}
            />
          </Suspense>
        </LazyBoundary>
      ) : null}

      {data ? (
        <Section title={copy.release.details}>
          <Details data={data} />
        </Section>
      ) : null}
      {actions.bar}
      {actions.layers}
    </>
  )
}
