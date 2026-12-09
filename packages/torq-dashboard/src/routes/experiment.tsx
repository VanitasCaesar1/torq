import { useParams } from '@tanstack/react-router'
import { useMemo, type ReactNode } from 'react'
import { MIN_SAMPLE, experimentView, type ArmCounts, type ExperimentView } from 'torq-protocol'
import { Chart, ChartSkeleton, useChartGroup, type ChartLine } from '@/components/chart/chart'
import { dayLabel } from '@/components/chart/events'
import { ChartPanel, ChartTable } from '@/components/chart/panel'
import { useExperimentActions } from '@/components/experiment-actions'
import { ExperimentBadge } from '@/components/experiment-badge'
import { rateLabel } from '@/components/failure-rate'
import { Link } from '@/components/link'
import { PanelError, StaleRow } from '@/components/notices'
import { BackLink, PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { Region, revealOrder } from '@/components/region'
import { ReleaseLabel } from '@/components/release-label'
import { RolloutMeter } from '@/components/rollout-meter'
import { Bar } from '@/components/skeletons'
import { StateBadge } from '@/components/state-badge'
import { Badge } from '@/components/ui/badge'
import { copy } from '@/copy'
import { useExperiment, type ChannelKey } from '@/lib/api'
import { niceAxis } from '@/lib/chart-math'
import { rateOf } from '@/lib/compare'
import {
  errorsPerThousand,
  formatPerThousand,
  rateText,
  splitReasonText,
  unevenText,
  verdictLines,
} from '@/lib/experiment-view'
import { armName, outsideName } from '@/lib/experiments'
import { EMPTY, formatInt, formatInterval, formatRate, shortId } from '@/lib/format'
import { usePage } from '@/lib/page'
import { usePageStatus } from '@/lib/status'
import { NotFound } from '@/routes/not-found'

const SLOTS = ['--tq-series-1', '--tq-series-2', '--tq-series-3']

/** The header's card: the share of devices with its meter, the outside release, and for an ended one its outcome. */
function Summary({ view }: { view: ExperimentView }) {
  const { experiment } = view
  const running = experiment.state === 'running'
  const winner = experiment.arms.find((a) => a.releaseId === experiment.winnerReleaseId)
  const capped = view.since > experiment.startedAt.slice(0, 10)
  return (
    <Panel className="p-4" data-slot="experiment-summary">
      <div className="t-label text-muted-foreground">{copy.experiment.percentOf}</div>
      <div className="t-stat num mt-2">
        {experiment.percent}
        <span className="font-normal text-muted-foreground">%</span>
      </div>
      <RolloutMeter
        percent={experiment.percent}
        tone={running ? 'live' : 'stopped'}
        label={copy.experiment.percentOf}
        className="mt-3"
      />
      <p className="t-secondary mt-3">
        {running
          ? copy.experiment.outside(outsideName(view.outside))
          : experiment.outcome === 'winner' && winner
            ? copy.experiment.outcomeLine.winner(armName(winner))
            : copy.experiment.outcomeLine.none}
      </p>
      <p className="t-secondary mt-1 num">
        {copy.experiment.window(dayLabel(view.since), dayLabel(view.until))}
        {capped ? ` ${copy.experiment.windowCapped}` : ''}
      </p>
    </Panel>
  )
}

function RateCell({ f, n }: { f: number; n: number }) {
  const band = rateOf(f, n)
  if (n === 0 || !band) return <span className="text-subtle">{EMPTY}</span>
  if (n < MIN_SAMPLE) return <span className="num whitespace-nowrap">{rateText({ f, n }, MIN_SAMPLE)}</span>
  return (
    <span className="num" title={rateLabel(f, n) ?? undefined}>
      <span className="whitespace-nowrap">{formatRate(band.rate)}</span>{' '}
      <span className="whitespace-nowrap text-subtle">({formatInterval(band.lower, band.upper)})</span>
    </span>
  )
}

/** One Panel with a column for each arm: launches, failure rate and its interval, JavaScript errors, not marked. */
function ArmsPanel({ view }: { view: ExperimentView }) {
  const { experiment } = view
  const words = copy.experiment.panel
  const rows: { label: string; cell: (i: number) => ReactNode }[] = [
    { label: words.launches, cell: (i) => formatInt(view.arms[i]!.counts.n) },
    { label: words.failureRate, cell: (i) => <RateCell f={view.arms[i]!.counts.f} n={view.arms[i]!.counts.n} /> },
    { label: words.jsErrors, cell: (i) => formatPerThousand(errorsPerThousand(view.arms[i]!.counts)) },
    { label: words.notMarked, cell: (i) => formatInt(view.arms[i]!.counts.notMarked) },
  ]
  return (
    <Panel className="overflow-clip" data-slot="arms-panel">
      <table className="w-full table-fixed border-collapse text-left">
        <caption className="sr-only">{words.arms}</caption>
        <thead>
          <tr className="border-b border-border align-top">
            <td className="w-[34%] sm:w-[260px]" />
            {experiment.arms.map((arm) => {
              const win = experiment.state === 'ended' && experiment.winnerReleaseId === arm.releaseId
              return (
                <th key={arm.releaseId} scope="col" className="px-3 py-3 font-normal sm:px-4">
                  <span className="flex flex-wrap items-center gap-x-1.5">
                    <Link href={`/r/${arm.releaseId}`} className="mono" title={arm.releaseId}>
                      {shortId(arm.releaseId)}
                    </Link>
                    <ReleaseLabel label={arm.label} size={13} />
                  </span>
                  <span className="t-secondary mt-0.5 block">{words.weightOf(arm.weight)}</span>
                  <span className="mt-1.5 flex flex-wrap gap-1">
                    {win ? <Badge tone="good">{copy.experiment.winner}</Badge> : null}
                    {experiment.state === 'running' && !arm.enabled ? <StateBadge state="stopped" /> : null}
                    {experiment.state === 'running' && arm.enabled && arm.paused ? (
                      <StateBadge state="paused" percent={experiment.percent} />
                    ) : null}
                  </span>
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className="border-b border-border last:border-0">
              <th scope="row" className="t-cell px-3 py-2.5 align-top font-normal text-muted-foreground sm:px-4">
                {row.label}
              </th>
              {experiment.arms.map((arm, i) => (
                <td key={arm.releaseId} className="t-cell px-3 py-2.5 align-top sm:px-4">
                  {row.cell(i)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  )
}

/**
 * Under the Panel: the split check's words, then the verdict lines. An uneven split replaces the verdicts, because a
 * comparison of arms that did not get their share is not a fair one.
 */
function Verdicts({ view }: { view: ExperimentView }) {
  const uneven = view.split.ran && !view.split.even
  const reason = !view.split.ran ? splitReasonText(view.split.reason) : null
  const lines = uneven ? [] : verdictLines(view, MIN_SAMPLE)
  if (!uneven && !reason && lines.length === 0) return null
  return (
    <div className="mt-4 flex flex-col gap-1" data-slot="verdicts">
      {uneven && view.split.ran ? (
        <p role="status" data-slot="split-uneven" className="t-cell">
          {unevenText(view.experiment, view.split.shares)}
        </p>
      ) : null}
      {reason ? (
        <p data-slot="split-note" className="t-cell text-muted-foreground">
          {reason}
        </p>
      ) : null}
      {lines.map((line) => (
        <p key={line} data-slot="verdict" className="t-cell">
          {line}
        </p>
      ))}
    </div>
  )
}

/** The Activity charts: one line for each arm. */
function Charts({ view }: { view: ExperimentView }) {
  const group = useChartGroup()
  const names = useMemo(() => view.days.map((d) => d.day), [view])
  const arms = view.experiment.arms
  const defs = useMemo(
    () => [
      {
        id: 'downloads',
        title: copy.experiment.charts.downloads,
        value: (c: ArmCounts) => c.downloads,
        percent: false,
      },
      {
        id: 'launches',
        title: copy.experiment.charts.launches,
        value: (c: ArmCounts) => c.n,
        percent: false,
      },
      {
        id: 'failure',
        title: copy.experiment.charts.failureRate,
        value: (c: ArmCounts) => (c.n === 0 ? null : (c.f / c.n) * 100),
        percent: true,
      },
    ],
    [],
  )
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2" data-slot="experiment-charts">
      {defs.map((def, index) => {
        const lines: ChartLine[] = arms.map((arm, i) => ({
          id: arm.releaseId,
          label: armName(arm),
          token: SLOTS[i]!,
          values: view.days.map((d) => {
            const counts = d.releases[arm.releaseId]
            return counts ? def.value(counts) : null
          }),
        }))
        const max = Math.max(1, ...lines.flatMap((l) => l.values.filter((v): v is number => v !== null)))
        const nice = niceAxis(max)
        const format = def.percent
          ? (v: number) => (v === 0 ? '0' : `${Number.isInteger(v) ? v : v.toFixed(1)}%`)
          : formatInt
        const cell = (v: number | null) => (v === null ? EMPTY : def.percent ? formatRate(v) : formatInt(v))
        return (
          <ChartPanel
            key={def.id}
            title={def.title}
            keys={
              <>
                {lines.map((line) => (
                  <span key={line.id} className="chart-key">
                    <svg width="12" height="2" aria-hidden="true">
                      <line x1="0" y1="1" x2="12" y2="1" stroke={`var(${line.token})`} strokeWidth="2" />
                    </svg>
                    {line.label}
                  </span>
                ))}
              </>
            }
            chart={
              <Chart
                id={def.id}
                title={def.title}
                days={names}
                lines={lines}
                yMax={nice.top}
                ticks={nice.ticks}
                format={format}
                events={[]}
                group={group}
                laneTabbable={index === 0}
                summary={copy.chart.summary(
                  def.title,
                  names.length,
                  lines.map((l) => `${l.label} ${cell(l.values.at(-1) ?? null)}`).join(', '),
                )}
              />
            }
            table={
              <ChartTable
                days={names}
                columns={lines.map((l) => ({ label: l.label, values: l.values.map(cell) }))}
                events={names.map(() => [])}
              />
            }
          />
        )
      })}
    </div>
  )
}

function Skeletons() {
  return (
    <>
      <Panel className="min-h-[188px] p-4" aria-hidden="true">
        <Bar width={120} />
        <Bar width={64} className="mt-3 h-6" />
        <Bar width="70%" className="mt-3" />
      </Panel>
    </>
  )
}

/** One experiment (`/x/:experimentId`): its share of devices, a column for each arm, the verdict and the charts. */
export function Experiment() {
  const { experimentId } = useParams({ strict: false }) as { experimentId: string }
  const query = useExperiment(experimentId)
  const status = usePageStatus([query])
  const data = query.data
  const view = useMemo(() => (data ? experimentView(data, MIN_SAMPLE) : null), [data])
  const experiment = data?.experiment
  const channel: ChannelKey = {
    appId: experiment?.appId ?? '',
    platform: experiment?.platform ?? '',
    channel: experiment?.channel ?? '',
  }
  const where = experiment ? `${experiment.platform}/${experiment.channel}` : ''
  const actions = useExperimentActions(experiment, channel, outsideName(data?.outside ?? null))
  usePage(experiment ? `${copy.experiment.title} ${experiment.name}` : copy.experiment.title)
  const [r0, r1, r2] = revealOrder([data !== undefined, data !== undefined, data !== undefined]) as [
    boolean,
    boolean,
    boolean,
  ]

  if (query.isError && query.error.status === 404) return <NotFound />

  return (
    <>
      <BackLink
        href={experiment ? `/p/${experiment.appId}/${experiment.platform}/${experiment.channel}` : '/'}
        label={where || copy.nav.projects}
      />
      <PageHeader
        title={
          <>
            <span>{copy.experiment.title}</span>
            <span className="mono-title">{experiment?.name}</span>
            {experiment ? <ExperimentBadge experiment={experiment} /> : null}
          </>
        }
        actions={
          actions.buttons ? <div className="flex items-center gap-2 max-sm:hidden">{actions.buttons}</div> : null
        }
        className="sm:min-h-8 sm:coarse:min-h-11"
      />
      {actions.buttons ? <div className="-mt-3 mb-6 flex gap-2 sm:hidden">{actions.buttons}</div> : null}
      {status.stale ? <StaleRow since={status.since} onRetry={status.retry} retrying={status.retrying} /> : null}

      <Region ready={query.isError || r0} skeleton={<Skeletons />} data-stable="summary">
        {query.isError && !data ? (
          <Panel>
            <PanelError
              what={copy.errors.what.experiment}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </Panel>
        ) : view ? (
          <Summary view={view} />
        ) : null}
      </Region>

      {view ? (
        <section className="mt-8">
          <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.experiment.panel.arms}</h2>
          <Region ready={r1} above={r0} skeleton={<Panel className="h-[220px]" />}>
            <ArmsPanel view={view} />
            <Verdicts view={view} />
          </Region>
        </section>
      ) : null}

      {view ? (
        <section className="mt-8">
          <h2 className="t-section mb-3 flex min-h-7 items-center">{copy.experiment.charts.title}</h2>
          <Region
            ready={r2}
            above={r1}
            skeleton={
              <Panel className="p-4">
                <ChartSkeleton />
                <div className="mt-2 h-7" />
              </Panel>
            }
          >
            <Charts view={view} />
          </Region>
        </section>
      ) : null}
      {actions.layers}
    </>
  )
}
