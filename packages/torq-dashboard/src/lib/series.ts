import { wilson, type AuditEntry, type ReleaseDay } from 'torq-protocol'

/** The ranges the toggle offers. The URL keeps the choice, and 14 is the default, to match `torq insights`. */
export const RANGES = [7, 14, 30, 90] as const
export type Range = (typeof RANGES)[number]
export const DEFAULT_RANGE: Range = 14

export function parseRange(value: unknown): Range {
  const n = Number(value)
  return (RANGES as readonly number[]).includes(n) ? (n as Range) : DEFAULT_RANGE
}

/** The last `range` days of a longer, oldest-first list. */
export const lastDays = <T>(days: T[], range: number): T[] => days.slice(Math.max(0, days.length - range))

export interface RatePoint {
  /** A percentage, or null on a day with no launches. */
  rate: number | null
  lower: number | null
  upper: number | null
  failures: number
  /** First launches that day: applied plus failures that count (`incompatible` doesn't). */
  n: number
}

/** One day's failure rate and its 95% interval, the same way the summary counts: `incompatible` is left out. */
export function dayRate(day: Pick<ReleaseDay, 'applied' | 'failed' | 'reasons'>): RatePoint {
  const failures = day.failed - (day.reasons.incompatible ?? 0)
  const n = day.applied + failures
  const band = wilson(failures, n)
  if (!band) return { rate: null, lower: null, upper: null, failures, n }
  return { rate: (failures / n) * 100, lower: band.lower * 100, upper: band.upper * 100, failures, n }
}

type Shares = { reason: string; count: number; share: number }[]

function sharesOf(lists: Record<string, number>[]): Shares {
  const totals = new Map<string, number>()
  for (const list of lists)
    for (const [reason, count] of Object.entries(list)) totals.set(reason, (totals.get(reason) ?? 0) + count)
  const all = [...totals.values()].reduce((sum, n) => sum + n, 0)
  return [...totals]
    .map(([reason, count]) => ({ reason, count, share: all === 0 ? 0 : count / all }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
}

/** Failed events by reason over the days shown, biggest first, with each one's share of all failures. */
export function reasonShares(days: Pick<ReleaseDay, 'reasons'>[]): Shares {
  return sharesOf(days.map((day) => day.reasons))
}

/**
 * Rejected launch answers by reason over the days shown, with each one's share of all rejections. Its own list: a failure
 * share is out of launches that applied an update, and this one is out of the rejections themselves.
 */
export function rejectedShares(days: Pick<ReleaseDay, 'rejectedReasons'>[]): Shares {
  return sharesOf(days.map((day) => day.rejectedReasons))
}

/** The events whose day is one of the days shown (UTC), oldest first. */
export function eventsIn(events: AuditEntry[], days: string[]): AuditEntry[] {
  const first = days[0]
  return first === undefined ? [] : events.filter((e) => e.at.slice(0, 10) >= first)
}
