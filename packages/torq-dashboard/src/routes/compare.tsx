import { useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { GitCompareArrows } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import type { ArmCounts, CompareResponse, DashRelease } from 'torq-protocol'
import { Chart, ChartSkeleton, useChartGroup } from '@/components/chart/chart'
import { dayLabel } from '@/components/chart/events'
import { ChartPanel, ChartTable } from '@/components/chart/panel'
import { Link } from '@/components/link'
import { PanelError, StaleRow } from '@/components/notices'
import { BackLink, PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { ReleaseLabel } from '@/components/release-label'
import { Bar } from '@/components/skeletons'
import { StateBadge, badgeOf } from '@/components/state-badge'
import { Button } from '@/components/ui/button'
import { Empty } from '@/components/ui/empty'
import { NativeSelect } from '@/components/ui/native-select'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { copy } from '@/copy'
import { ApiError, useCompare, useReleases, type ChannelKey } from '@/lib/api'
import { MIN_SAMPLE, dayRateOf, jsErrorsPer1000, pickerOptions, rateOf, verdictText } from '@/lib/compare'
import { failureAxis, niceAxis } from '@/lib/chart-math'
import { EMPTY, formatInt, formatInterval, formatRate, releaseName, shortId } from '@/lib/format'
import { usePage } from '@/lib/page'
import { RANGES, parseRange } from '@/lib/series'
import { usePageStatus } from '@/lib/status'
import { NotFound } from '@/routes/not-found'

/** A failure rate cell: the rate and its interval, or the counts under the minimum sample, or a dash. */
function RateCell({ counts }: { counts: ArmCounts }) {
  const { f, n } = counts
  if (n === 0) return <span className="text-subtle">{EMPTY}</span>
  if (n < MIN_SAMPLE) {
    return (
      <>
        <span className="num">{`${formatInt(f)} of ${formatInt(n)}`}</span>
        <span className="t-secondary block">{copy.compare.smallSample}</span>
      </>
    )
  }
  const band = rateOf(f, n)!
  return (
    <>
      <span className="num">{formatRate(band.rate)}</span>
      <span className="num t-secondary block">{copy.compare.intervalFact(formatInterval(band.lower, band.upper))}</span>
    </>
  )
}

function jsCell(counts: ArmCounts): ReactNode {
  const value = jsErrorsPer1000(counts)
  return value === null ? (
    <span className="text-subtle">{EMPTY}</span>
  ) : (
    <span className="num">{formatRate(value).slice(0, -1)}</span>
  )
}

/** A side's picker: every release of the channel, with the other side's own choice disabled. */
function Picker({
  label,
  side,
  other,
  channel,
  onPick,
}: {
  label: string
  side: DashRelease
  other: string
  channel: ChannelKey
  onPick: (id: string) => void
}) {
  const list = useReleases(channel)
  const options = pickerOptions(list.data?.releases ?? [], side)
  return (
    <NativeSelect
      className="w-full max-w-[220px]"
      aria-label={label}
      value={side.id}
      onChange={(event) => onPick(event.target.value)}
    >
      {options.map((r) => (
        <option key={r.id} value={r.id} disabled={r.id === other}>
          {releaseName(r)}
        </option>
      ))}
    </NativeSelect>
  )
}

function Column({ children }: { children: ReactNode }) {
  return <td className="min-w-0 px-4 py-3 align-top">{children}</td>
}

function CompareTable({
  data,
  channel,
  onPick,
}: {
  data: CompareResponse
  channel: ChannelKey
  onPick: (side: 'a' | 'b', id: string) => void
}) {
  const { a, b } = data
  const rows: { key: string; label: string; cell: (c: ArmCounts) => ReactNode }[] = [
    { key: 'launches', label: copy.compare.rows.launches, cell: (c) => <span className="num">{formatInt(c.n)}</span> },
    { key: 'failures', label: copy.compare.rows.failures, cell: (c) => <span className="num">{formatInt(c.f)}</span> },
    { key: 'rate', label: copy.compare.rows.failureRate, cell: (c) => <RateCell counts={c} /> },
    { key: 'js', label: copy.compare.rows.jsErrors, cell: jsCell },
    {
      key: 'marked',
      label: copy.compare.rows.notMarked,
      cell: (c) => <span className="num">{formatInt(c.notMarked)}</span>,
    },
  ]
  const side = (which: 'a' | 'b', value: CompareResponse['a'], other: CompareResponse['a']) => (
    <th scope="col" className="min-w-0 px-4 py-3 text-left align-top font-normal">
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
        <Link href={`/r/${value.release.id}`} className="mono" title={value.release.id}>
          {shortId(value.release.id)}
        </Link>
        <ReleaseLabel label={value.release.label} size={13} />
      </div>
      <div className="mt-2">
        <Picker
          label={which === 'a' ? copy.compare.left : copy.compare.right}
          side={value.release}
          other={other.release.id}
          channel={channel}
          onPick={(id) => onPick(which, id)}
        />
      </div>
      <div className="mt-2">
        <StateBadge state={badgeOf(value.release.state)} percent={value.release.rolloutPercent} />
      </div>
    </th>
  )
  return (
    <table className="w-full table-fixed border-collapse" aria-label={copy.compare.table} data-slot="compare-table">
      <colgroup>
        <col className="w-[34%] sm:w-[40%]" />
        <col />
        <col />
      </colgroup>
      <thead>
        <tr className="border-b border-border">
          <td />
          {side('a', a, b)}
          {side('b', b, a)}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key} className="t-cell border-b border-border last:border-0">
            <th scope="row" className="min-w-0 px-4 py-3 text-left align-top font-normal text-muted-foreground">
              {row.label}
            </th>
            <Column>{row.cell(a.counts)}</Column>
            <Column>{row.cell(b.counts)}</Column>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function TableSkeleton() {
  return (
    <Panel className="p-4" aria-hidden="true">
      <div className="flex gap-4">
        <Bar width="34%" className="h-16" />
        <Bar width="30%" className="h-16" />
        <Bar width="30%" className="h-16" />
      </div>
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="mt-4 flex gap-4">
          <Bar width="34%" />
          <Bar width="30%" />
          <Bar width="30%" />
        </div>
      ))}
    </Panel>
  )
}

function Key({ token, text }: { token: string; text: string }) {
  return (
    <span className="chart-key">
      <svg width="12" height="2" aria-hidden="true">
        <line x1="0" y1="1" x2="12" y2="1" stroke={`var(${token})`} strokeWidth="2" />
      </svg>
      {text}
    </span>
  )
}

/** Two lines per chart, one for each release: the failure rate and the healthy first launches. */
function Activity({ data }: { data: CompareResponse }) {
  const group = useChartGroup()
  const { a, b } = data
  const names = useMemo(() => data.days.map((d) => d.day), [data])
  const an = releaseName(a.release)
  const bn = releaseName(b.release)
  const born = (r: DashRelease) => r.createdAt.slice(0, 10)
  const series = useMemo(() => {
    const pick = (id: string, release: DashRelease) =>
      data.days.map((d) => ({ day: d.day, counts: d.releases[id] as ArmCounts, before: d.day < born(release) }))
    return { a: pick(a.release.id, a.release), b: pick(b.release.id, b.release) }
  }, [data, a.release, b.release])
  const rates = {
    a: series.a.map((p) => (p.before ? null : dayRateOf(p.counts))),
    b: series.b.map((p) => (p.before ? null : dayRateOf(p.counts))),
  }
  const healthy = {
    a: series.a.map((p) => (p.before ? null : p.counts.n - p.counts.f)),
    b: series.b.map((p) => (p.before ? null : p.counts.n - p.counts.f)),
  }
  const axis = failureAxis({
    threshold: null,
    rates: [...rates.a, ...rates.b].map((r) => r ?? 0),
    uppers: [...rates.a, ...rates.b].map((r) => r ?? 0),
    previous: null,
  })
  const top = Math.max(1, ...[...healthy.a, ...healthy.b].filter((v): v is number => v !== null))
  const nice = niceAxis(top)
  const none = names.map(() => [] as string[])
  const mk = (
    id: string,
    title: string,
    lines: { a: (number | null)[]; b: (number | null)[] },
    ticks: number[],
    yMax: number,
    format: (v: number) => string,
    first: boolean,
  ) => (
    <Chart
      id={id}
      title={title}
      days={names}
      events={[]}
      group={group}
      laneTabbable={first}
      lines={[
        { id: `${id}-a`, label: an, token: '--tq-series-1', values: lines.a },
        { id: `${id}-b`, label: bn, token: '--tq-series-2', values: lines.b },
      ]}
      yMax={yMax}
      ticks={ticks}
      format={format}
      summary={copy.chart.summary(title, names.length, EMPTY)}
    />
  )
  const table = (lines: { a: (number | null)[]; b: (number | null)[] }, format: (v: number) => string) => (
    <ChartTable
      days={names}
      columns={[
        { label: an, values: lines.a.map((v) => (v === null ? EMPTY : format(v))) },
        { label: bn, values: lines.b.map((v) => (v === null ? EMPTY : format(v))) },
      ]}
      events={none}
    />
  )
  const keys = (
    <>
      <Key token="--tq-series-1" text={an} />
      <Key token="--tq-series-2" text={bn} />
    </>
  )
  const percent = (v: number) => (v === 0 ? '0' : `${formatInt(v)}%`)
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <ChartPanel
        title={copy.compare.charts.failureRate}
        keys={keys}
        chart={mk('compare-failure', copy.compare.charts.failureRate, rates, axis.ticks, axis.max, percent, true)}
        table={table(rates, formatRate)}
      />
      <ChartPanel
        title={copy.compare.charts.healthy}
        keys={keys}
        chart={mk('compare-healthy', copy.compare.charts.healthy, healthy, nice.ticks, nice.top, formatInt, false)}
        table={table(healthy, formatInt)}
      />
    </div>
  )
}

function ChartsSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" aria-hidden="true">
      {Object.values(copy.compare.charts).map((title) => (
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

/**
 * Two releases of one channel side by side (`/compare/:a/:b`), counted over the same UTC days: the table, the verdict
 * and the shared rule's note, and two activity charts. Each side has a release picker.
 */
export function Compare() {
  const { a, b } = useParams({ strict: false }) as { a: string; b: string }
  const search = useSearch({ strict: false }) as { days?: number }
  const range = parseRange(search.days)
  const navigate = useNavigate()
  const query = useCompare(a, b, range)
  const status = usePageStatus([query])
  const data = query.data
  const channel: ChannelKey = {
    appId: data?.a.release.appId ?? '',
    platform: data?.a.release.platform ?? '',
    channel: data?.a.release.channel ?? '',
  }
  usePage(
    data ? `${copy.compare.title} ${releaseName(data.a.release)} · ${releaseName(data.b.release)}` : copy.compare.title,
  )

  if (query.isError && query.error instanceof ApiError && query.error.status === 404) return <NotFound />

  const pick = (side: 'a' | 'b', id: string) =>
    void navigate({
      to: '/compare/$a/$b',
      params: side === 'a' ? { a: id, b } : { a, b: id },
      search: { days: range } as never,
    })
  const toggle = (
    <ToggleGroup
      className="max-sm:flex max-sm:w-full"
      aria-label={copy.compare.range}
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
  const backHref = data ? `/p/${data.a.release.appId}/${data.a.release.platform}/${data.a.release.channel}` : `/r/${a}`
  const notComparable = query.isError && query.error instanceof ApiError && query.error.code === 'invalid_request'

  return (
    <>
      <BackLink href={backHref} label={copy.compare.back} />
      <PageHeader
        title={
          <>
            <span>{copy.compare.title}</span>
            {data ? (
              <span className="mono-title">
                {releaseName(data.a.release)} · {releaseName(data.b.release)}
              </span>
            ) : null}
          </>
        }
      />
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}

      <div className="mb-3 flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <p className="t-cell text-muted-foreground">
          {data ? copy.compare.window(dayLabel(data.since), dayLabel(data.until)) : null}
        </p>
        <div className="max-sm:w-full">{toggle}</div>
      </div>

      <Region ready={query.isError || data !== undefined} skeleton={<TableSkeleton />} data-stable="compare">
        {notComparable ? (
          <Panel>
            <Empty
              level={2}
              icon={GitCompareArrows}
              title={copy.compare.notComparable.title}
              action={
                <Button asChild variant="secondary">
                  <Link href={backHref}>{copy.compare.notComparable.action}</Link>
                </Button>
              }
            >
              {copy.compare.notComparable.line}
            </Empty>
          </Panel>
        ) : query.isError && !data ? (
          <Panel>
            <PanelError
              what={copy.errors.what.compare}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </Panel>
        ) : data ? (
          <>
            <Panel className="overflow-clip">
              <CompareTable data={data} channel={channel} onPick={pick} />
            </Panel>
            <p role="status" className="t-body mt-4 [text-wrap:balance]" data-slot="verdict">
              {verdictText(data.a.release, data.a.counts, data.b.release, data.b.counts)}
            </p>
            <p className="t-cell mt-1 text-muted-foreground">{copy.compare.note}</p>
            <p className="t-cell mt-1 text-muted-foreground">{copy.compare.jsNote}</p>
          </>
        ) : null}
      </Region>

      {data || !query.isError ? (
        <section className="mt-8">
          <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.release.activity}</h2>
          <Region
            ready={data !== undefined}
            above={data !== undefined}
            skeleton={<ChartsSkeleton />}
            data-stable="charts"
          >
            {data ? <Activity data={data} /> : null}
          </Region>
        </section>
      ) : null}
    </>
  )
}
