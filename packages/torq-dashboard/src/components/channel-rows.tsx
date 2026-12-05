import { Link } from '@/components/link'
import { Panel, PanelHeader } from '@/components/panel'
import { FailureRate } from '@/components/failure-rate'
import { StateBadge, badgeOf } from '@/components/state-badge'
import { Badge } from '@/components/ui/badge'
import { copy } from '@/copy'
import { counts, noCount } from '@/lib/compare'
import { NBSP, formatRate, shortId } from '@/lib/format'
import { Icon } from '@/components/icon'
import { TriangleAlert } from 'lucide-react'
import type { ProjectChannel, ProjectsResponse } from 'torq-protocol'

/** The Projects page's grid: channel, release, state, adoption, failure rate, alert. A 16 px gap between columns. */
const GRID = 'grid grid-cols-[minmax(180px,1.4fr)_minmax(104px,1fr)_minmax(168px,1fr)_96px_168px_96px] gap-x-4'

/** Column headers: 32 px high, no fill, a 1 px bottom rule, once above the first panel. Hidden on a phone, where rows are cards. */
export function ColumnHeader() {
  const c = copy.projects.columns
  return (
    <div
      aria-hidden="true"
      className={`${GRID} t-label mb-0 hidden h-8 items-center border-b border-border px-4 text-muted-foreground sm:grid`}
    >
      <span>{c.channel}</span>
      <span>{c.release}</span>
      <span>{c.state}</span>
      <span className="text-right">{c.adoption}</span>
      <span>{c.failureRate}</span>
      <span>{c.alert}</span>
    </div>
  )
}

/**
 * One channel: the whole row is a real `<a>`. An open alert adds a 2 px critical line on its left edge, inside the
 * panel. Under 640 px it is a two-line card: the channel and the badge, then `01JG8Q2M… · 82.0% adoption · 0.4%
 * failures` in muted: the one dot-string allowed, because it is the row's data.
 */
export function ChannelRow({ appId, channel }: { appId: string; channel: ProjectChannel }) {
  const live = channel.live
  const href = `/p/${appId}/${channel.platform}/${channel.channel}`
  const name = `${channel.platform}/${channel.channel}`
  const alert = channel.openItems > 0
  if (!live) {
    return (
      <Link
        href={href}
        className={`${GRID} relative hidden h-11 items-center px-4 hover:bg-accent hover:no-underline sm:grid`}
      >
        <span className="mono font-medium">{name}</span>
        <span className="t-cell col-span-5 text-muted-foreground">{copy.projects.noEnabled}</span>
      </Link>
    )
  }
  const { f, n } = counts(live)
  const none = noCount(live)
  const adoption = none ? copy.release.noCount : formatRate(live.adoptionPercent ?? 0)
  const failures = n === 0 ? '—' : n < 20 ? `${f}${NBSP}of${NBSP}${n}` : formatRate((f / n) * 100)
  return (
    <Link
      href={href}
      data-alert={alert || undefined}
      className="relative block px-4 py-2.5 hover:bg-accent hover:no-underline data-[alert]:shadow-[inset_2px_0_0_var(--tq-crit-fill)] sm:grid sm:h-11 sm:items-center sm:py-0"
    >
      <span className={`${GRID} items-center max-sm:flex max-sm:justify-between max-sm:gap-2`}>
        <span className="mono truncate-1 font-medium">{name}</span>
        <span className="mono-12 truncate-1 max-sm:hidden" title={live.releaseId}>
          {shortId(live.releaseId)}
        </span>
        <span>
          <StateBadge state={badgeOf(live.state)} percent={live.rolloutPercent} />
        </span>
        <span className="t-cell num text-right max-sm:hidden">
          {none ? <span className="text-subtle">{adoption}</span> : adoption}
        </span>
        <span className="t-cell max-sm:hidden">
          <FailureRate summary={live} />
        </span>
        <span className="max-sm:hidden">
          {alert ? (
            <Badge tone="crit">
              <Icon icon={TriangleAlert} size={12} />
              {copy.state.alert}
            </Badge>
          ) : (
            <span className="t-cell text-subtle">{copy.projects.noOpen}</span>
          )}
        </span>
      </span>
      <span className="t-secondary num mt-0.5 block sm:hidden">
        {shortId(live.releaseId)} · {none ? adoption : `${adoption}${NBSP}${copy.projects.adoptionWord}`} · {failures}
        {NBSP}
        {copy.projects.failuresWord}
      </span>
    </Link>
  )
}

/** One Panel of rows. The Projects page gives each project a header; the project page's one Panel has none. */
export function ChannelPanel({ project, header }: { project: ProjectsResponse['projects'][number]; header: boolean }) {
  const label = project.name ?? project.appId
  return (
    <Panel className="overflow-clip" aria-label={label}>
      {header ? (
        <PanelHeader className="border-b border-border">
          <Link href={`/p/${project.appId}`} className="truncate-1 hover:underline">
            {label}
          </Link>
          <span className="t-secondary flex-none">{copy.projects.channelCount(project.channels.length)}</span>
        </PanelHeader>
      ) : null}
      <div className="flex flex-col divide-y divide-border">
        {project.channels.map((channel) => (
          <ChannelRow key={`${channel.platform}/${channel.channel}`} appId={project.appId} channel={channel} />
        ))}
      </div>
    </Panel>
  )
}
