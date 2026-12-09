import { CopyId } from '@/components/copy-id'
import { Link } from '@/components/link'
import { Panel, PanelHeader } from '@/components/panel'
import { FailureRate } from '@/components/failure-rate'
import { ReleaseLabel } from '@/components/release-label'
import { StateBadge, badgeOf } from '@/components/state-badge'
import { Badge } from '@/components/ui/badge'
import { copy } from '@/copy'
import { counts, noCount } from '@/lib/compare'
import { NBSP, formatRate, idWithLabel, shortId } from '@/lib/format'
import { Icon } from '@/components/icon'
import { TriangleAlert } from 'lucide-react'
import type { ProjectChannel, ProjectsResponse } from 'torq-protocol'

/** The Projects page's grid: channel, release, state, adoption, failure rate, alert. A 16 px gap between columns. */
const GRID = 'grid grid-cols-[minmax(180px,1.4fr)_minmax(104px,1fr)_minmax(168px,1fr)_96px_168px_96px] gap-x-4'

/**
 * The failures part of a phone card's data line: `0.4% failures`, `3 of 12 failures`, or nothing when no launch has
 * been counted, so the line never ends in a bare dash.
 */
export function failuresPhrase(f: number, n: number): string | null {
  if (n === 0) return null
  const value = n < 20 ? `${f}${NBSP}of${NBSP}${n}` : formatRate((f / n) * 100)
  return `${value}${NBSP}${copy.projects.failuresWord}`
}

/**
 * Column headers: 32 px high, no fill, a 1 px bottom rule and 8 px above the panel, once above the first panel. The
 * text starts 1 px in from the panel's edge, where the rows' text starts. Hidden on a phone, where rows are cards.
 */
export function ColumnHeader() {
  const c = copy.projects.columns
  return (
    <div
      aria-hidden="true"
      className={`${GRID} t-label mb-2 hidden h-8 items-center border-b border-border px-[17px] text-muted-foreground sm:grid`}
    >
      <span>{c.channel}</span>
      <span>{c.release}</span>
      <span>{c.state}</span>
      <span className="text-right">{c.adoption}</span>
      <span className="pl-3">{c.failureRate}</span>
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
  // An older server does not send `openAlerts`.
  const alert = (channel.openAlerts ?? 0) > 0
  if (!live) {
    return (
      <Link
        href={href}
        className="relative block px-4 py-2.5 hover:bg-accent hover:no-underline sm:grid sm:h-11 sm:items-center sm:py-0"
      >
        <span className={`${GRID} items-center max-sm:block`}>
          <span className="mono font-medium">{name}</span>
          <span className="t-secondary mt-0.5 block sm:t-cell sm:col-span-5 sm:mt-0">{copy.projects.noEnabled}</span>
        </span>
      </Link>
    )
  }
  const { f, n } = counts(live)
  const none = noCount(live)
  const adoption = none ? copy.release.noCount : formatRate(live.adoptionPercent ?? 0)
  return (
    // The copy button can't sit inside the link (a button in an `<a>` is invalid), so it is a sibling over the release
    // column: an overlay with the row's own grid. The group's hover, not the link's, tints the row.
    <div className="group/row relative">
      <Link
        href={href}
        data-alert={alert || undefined}
        className="relative block px-4 py-2.5 group-hover/row:bg-accent hover:no-underline data-[alert]:shadow-[inset_2px_0_0_var(--tq-crit-fill)] sm:grid sm:h-11 sm:items-center sm:py-0"
      >
        <span className={`${GRID} items-center max-sm:flex max-sm:justify-between max-sm:gap-2`}>
          <span className="mono truncate-1 font-medium">{name}</span>
          <span className="mono-12 truncate-1 max-sm:hidden" title={live.releaseId}>
            {shortId(live.releaseId)} <ReleaseLabel label={live.label} />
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
          {[
            idWithLabel(live.releaseId, live.label),
            none ? adoption : `${adoption}${NBSP}${copy.projects.adoptionWord}`,
            failuresPhrase(f, n),
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </Link>
      <div className={`${GRID} pointer-events-none absolute inset-0 hidden items-center px-4 sm:grid`}>
        <span />
        <span className="mono-12 flex min-w-0 items-center gap-1.5">
          {/* The width of the id and label the link shows, set in the same type so the button follows them. */}
          <span aria-hidden="true" className="invisible flex-none whitespace-pre">
            {idWithLabel(live.releaseId, live.label)}
          </span>
          <CopyId
            id={live.releaseId}
            label={`${copy.ids.copyRelease} ${shortId(live.releaseId)}`}
            className="pointer-events-auto"
          />
        </span>
      </div>
    </div>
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
