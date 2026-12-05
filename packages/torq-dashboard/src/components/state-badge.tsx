import { Box, CircleCheck, Clock, MessageSquare, Pause, Square, TriangleAlert, type LucideIcon } from 'lucide-react'
import { Icon } from '@/components/icon'
import { Badge, type Tone } from '@/components/ui/badge'
import { copy } from '@/copy'

export type BadgeState = 'stopped' | 'paused' | 'rolling' | 'live' | 'embedded' | 'alert' | 'reminder' | 'report'

/**
 * The rollout ring is 12 px: a 1.5 px track in the state's border colour and an arc in its icon colour, clockwise from
 * 12 o'clock, with butt caps. It is the plain cousin of the logo's wheel.
 */
export function RolloutRing({ percent, tone = 'info' }: { percent: number; tone?: 'info' | 'warn' }) {
  const arc = Math.max(0, Math.min(100, percent))
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" data-slot="rollout-ring">
      <circle
        cx="6"
        cy="6"
        r="5.25"
        strokeWidth="1.5"
        className={tone === 'warn' ? 'stroke-warn-border' : 'stroke-info-border'}
      />
      <circle
        cx="6"
        cy="6"
        r="5.25"
        strokeWidth="1.5"
        pathLength={100}
        strokeDasharray={`${arc} ${100 - arc}`}
        strokeLinecap="butt"
        transform="rotate(-90 6 6)"
        className={tone === 'warn' ? 'stroke-warn-icon' : 'stroke-info-icon'}
      />
    </svg>
  )
}

const SIMPLE: Record<
  'stopped' | 'live' | 'embedded' | 'alert' | 'reminder' | 'report',
  { icon: LucideIcon; tone: Tone; label: string }
> = {
  stopped: { icon: Square, tone: 'neutral', label: copy.state.stopped },
  live: { icon: CircleCheck, tone: 'good', label: copy.state.live },
  embedded: { icon: Box, tone: 'neutral', label: copy.state.embedded },
  alert: { icon: TriangleAlert, tone: 'crit', label: copy.state.alert },
  reminder: { icon: Clock, tone: 'neutral', label: copy.state.reminder },
  report: { icon: MessageSquare, tone: 'info', label: copy.state.report },
}

/**
 * A release's state or an item's severity, always an icon and a word. When states overlap the badge shows the first
 * that applies: stopped, then paused, then rolling out, then live. `percent` is the stored rollout percentage.
 */
export function StateBadge({
  state,
  percent = 0,
  className,
}: {
  state: BadgeState
  percent?: number
  className?: string
}) {
  if (state === 'paused') {
    return (
      <Badge tone="warn" className={className}>
        <Icon icon={Pause} size={12} />
        {copy.state.paused(Math.round(percent))}
      </Badge>
    )
  }
  if (state === 'rolling') {
    return (
      <Badge tone="info" className={className}>
        <RolloutRing percent={percent} />
        {copy.state.rollingOut(Math.round(percent))}
      </Badge>
    )
  }
  const { icon, tone, label } = SIMPLE[state]
  return (
    <Badge tone={tone} className={className}>
      <Icon icon={icon} size={12} />
      {label}
    </Badge>
  )
}

/** The state a release's fields add up to. */
export function releaseState(release: { enabled: boolean; paused: boolean; percent: number }): BadgeState {
  if (!release.enabled) return 'stopped'
  if (release.paused) return 'paused'
  return release.percent < 100 ? 'rolling' : 'live'
}

/** An item's state (Open, Acknowledged, Resolved) is plain text: foreground for Open, muted for the others. */
export function ItemState({ state }: { state: 'open' | 'acknowledged' | 'resolved' }) {
  return <span className={state === 'open' ? 't-secondary text-foreground' : 't-secondary'}>{copy.state[state]}</span>
}

/** The server's state names the badge's: `rolling_out` is `rolling`. */
export function badgeOf(state: 'stopped' | 'paused' | 'rolling_out' | 'live'): BadgeState {
  return state === 'rolling_out' ? 'rolling' : state
}
