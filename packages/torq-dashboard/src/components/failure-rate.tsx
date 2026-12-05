import type { ReleaseSummary } from 'torq-protocol'
import { copy } from '@/copy'
import { MIN_SAMPLE, counts, rateOf } from '@/lib/compare'
import { EMPTY, NBSP, formatInt, formatInterval, formatRate } from '@/lib/format'

/** "6.1%, 95% interval 4.3 to 8.5, 31 of 508": the label and the title of a failure-rate cell. */
export function rateLabel(f: number, n: number): string | null {
  const band = rateOf(f, n)
  if (!band || n < MIN_SAMPLE) return null
  return `${formatRate(band.rate)}, 95% interval ${formatInterval(band.lower, band.upper).replace('–', ' to ')}, ${formatInt(f)} of ${formatInt(n)}`
}

/**
 * `6.1% (4.3–8.5)`: the rate in foreground 400 and its 95% Wilson interval in subtle, an en dash, no repeated %. In a
 * table the cell is a grid (6ch, then 11ch, 6 px apart): rates are right-aligned so they line up, intervals
 * left-aligned so they share an edge. Under 20 first launches it shows the counts across both columns, `3 of 11`, in
 * foreground: an early failure is the signal people need most. With none at all it is "—".
 */
export function FailureRate({ summary }: { summary: ReleaseSummary }) {
  const { f, n } = counts(summary)
  if (n === 0) return <span className="text-subtle">{EMPTY}</span>
  if (n < MIN_SAMPLE) {
    const text = `${formatInt(f)}${NBSP}of${NBSP}${formatInt(n)}`
    const label = `${copy.release.smallSample}, ${f} of ${n}`
    return (
      <span className="num whitespace-nowrap" title={label} aria-label={label}>
        {text}
      </span>
    )
  }
  const band = rateOf(f, n)!
  const label = rateLabel(f, n)!
  return (
    <span className="num inline-grid grid-cols-[6ch_11ch] gap-x-1.5 whitespace-nowrap" title={label} aria-label={label}>
      <span className="text-right">{formatRate(band.rate)}</span>
      <span className="text-subtle">({formatInterval(band.lower, band.upper)})</span>
    </span>
  )
}
