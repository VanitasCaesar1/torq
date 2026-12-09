import { Check, Pause, Play, Square, TriangleAlert, Undo2, type LucideIcon } from 'lucide-react'
import type { AuditEntry } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { ReleaseLabel } from '@/components/release-label'
import { RolloutRing } from '@/components/state-badge'
import { copy } from '@/copy'
import { clock, eventKind, sentence, whoOf, type EventKind } from '@/lib/audit'
import { shortId } from '@/lib/format'
import { threeLetterMonth } from '@/lib/time'

const GLYPHS: Record<Exclude<EventKind, 'rollout'>, { icon: LucideIcon; tone: string }> = {
  paused: { icon: Pause, tone: 'ev-warn' },
  unpaused: { icon: Play, tone: 'ev-info' },
  stopped: { icon: Square, tone: 'ev-neutral' },
  enabled: { icon: Play, tone: 'ev-info' },
  rollback: { icon: Undo2, tone: 'ev-neutral' },
  opened: { icon: TriangleAlert, tone: 'ev-crit' },
  resolved: { icon: Check, tone: 'ev-neutral' },
}

/** An event's 12 px glyph: the state badges' icons in their icon colours. A rollout is the ring, filled to the new percentage. */
export function EventGlyph({ entry }: { entry: AuditEntry }) {
  const kind = eventKind(entry)
  if (kind === null) return null
  if (kind === 'rollout') {
    const to = entry.detail?.to
    return (
      <span className="ev-info inline-flex" aria-hidden="true">
        <RolloutRing percent={typeof to === 'number' ? to : 0} />
      </span>
    )
  }
  const { icon, tone } = GLYPHS[kind]
  return (
    <span className={`${tone} inline-flex`} aria-hidden="true">
      <Icon icon={icon} size={12} />
    </span>
  )
}

/** A mark on the lane: one event, or a cluster of them. */
export interface Mark {
  /** Index of the day the newest event happened on. */
  idx: number
  /** The days the cluster spans, first to last index. */
  from: number
  to: number
  /** Events in the cluster, oldest first. */
  entries: AuditEntry[]
  /** True when the cluster holds an alert opening: it shows a triangle before its count. */
  alert: boolean
}

export const hasAlert = (entries: AuditEntry[]) => entries.some((e) => e.action === 'item.opened')

const dayLabel = (day: string) =>
  threeLetterMonth(
    new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
      new Date(`${day}T00:00:00Z`),
    ),
  )
const weekdayLabel = (day: string) =>
  threeLetterMonth(
    new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(
      new Date(`${day}T00:00:00Z`),
    ),
  )

export { dayLabel, weekdayLabel }

/** The date line of a tooltip: "Tue 2 Dec (UTC)", or "1–3 Dec (UTC)" for a chip that spans days. */
export function dateLine(days: string[], from: number, to: number): string {
  if (from === to) return `${weekdayLabel(days[from]!)} (${copy.chart.utc})`
  return `${dayLabel(days[from]!)}–${dayLabel(days[to]!)} (${copy.chart.utc})`
}

/** "Rollout 5% to 10%, Sam, Wednesday 2 December, 14:32 UTC": a mark's full sentence for screen readers. */
export function markLabel(mark: Mark, days: string[]): string {
  if (mark.entries.length === 1) {
    const entry = mark.entries[0]!
    const who = whoOf(entry)
    const by = who.kind === 'machine' ? who.label : who.name
    const date = new Intl.DateTimeFormat('en-GB', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      timeZone: 'UTC',
    }).format(new Date(entry.at))
    return `${sentence(entry).replace('→', 'to')}, ${by}, ${date}, ${clock(entry.at)} UTC`
  }
  const last = days[mark.to]!
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(
    new Date(`${last}T00:00:00Z`),
  )
  return `${copy.chart.eventsAt(mark.entries.length, date)}`
}

/**
 * The events part of a tooltip, under a rule: one row per event (glyph, sentence, time), at most five, then "and 3
 * more". Who did it sits under the sentence. `withDay` shows "2 Dec, 14:32" for a chip that spans days, and `prefix`
 * puts the release id first (the adoption chart).
 */
export function TipEvents({ entries, withDay, prefix }: { entries: AuditEntry[]; withDay: boolean; prefix?: boolean }) {
  const shown = entries.slice(-5).reverse()
  const hidden = entries.length - shown.length
  return (
    <>
      <div className="sep" />
      {shown.map((entry) => {
        const who = whoOf(entry)
        const time = withDay ? `${dayLabel(entry.at.slice(0, 10))}, ${clock(entry.at)}` : clock(entry.at)
        return (
          <div className="ev" key={entry.id}>
            <EventGlyph entry={entry} />
            <div className="min-w-0">
              <div className="ev-s">
                {prefix && entry.target ? (
                  <span className="mono-12 mr-1.5 text-muted-foreground">
                    {shortId(entry.target)}
                    {entry.label != null ? (
                      <>
                        {' '}
                        <ReleaseLabel label={entry.label} />
                      </>
                    ) : null}
                  </span>
                ) : null}
                {sentence(entry)}
              </div>
              <div className={who.kind === 'machine' ? 'ev-w mono-12' : 'ev-w'}>
                {who.kind === 'machine' ? who.label : who.name}
              </div>
            </div>
            <span className="ev-t num">{time}</span>
          </div>
        )
      })}
      {hidden > 0 ? <div className="more">{copy.chart.andMore(hidden)}</div> : null}
    </>
  )
}

export function AlertCount({ count }: { count: number }) {
  return (
    <>
      <span className="ev-crit inline-flex" aria-hidden="true">
        <Icon icon={TriangleAlert} size={12} />
      </span>
      <span className="num">{count}</span>
    </>
  )
}
