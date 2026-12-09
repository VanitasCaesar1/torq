import { MIN_SAMPLE, compareReleases, wilson, type PreviousRelease, type ReleaseSummary } from 'torq-protocol'

export { MIN_SAMPLE }

/** Failures (not counting `incompatible`) and first launches, the numbers behind a failure rate. */
export function counts(summary: ReleaseSummary): { f: number; n: number } {
  const f = summary.failed - summary.incompatible
  return { f, n: summary.applied + f }
}

/** The rate and its 95% Wilson interval, as percentages. Null when n is 0. */
export function rateOf(f: number, n: number): { rate: number; lower: number; upper: number } | null {
  const band = wilson(f, n)
  if (!band) return null
  return { rate: (f / n) * 100, lower: band.lower * 100, upper: band.upper * 100 }
}

export type Sentence =
  | { kind: 'none' }
  | { kind: 'too-few'; id: string }
  | { kind: 'same'; id: string }
  | { kind: 'higher' | 'lower'; id: string; points: number; tiny: boolean }

export interface TileComparison {
  /** The tile's fourth line. */
  sentence: Sentence
  /** The previous release's level on the chart: drawn when it has at least 20 first launches. */
  line: { id: string; rate: number; lower: number; upper: number; f: number; n: number } | null
}

/**
 * The comparison table from "Numbers the console shows". The rule is `compareReleases`'s, which the `regression` check
 * shares; this adds the tile's text and the chart line.
 */
export function compare(own: ReleaseSummary, previous: PreviousRelease | null): TileComparison {
  if (!previous) return { sentence: { kind: 'none' }, line: null }
  const id = previous.id
  const before = counts(previous.summary)
  const beforeBand = rateOf(before.f, before.n)
  const line = beforeBand && before.n >= MIN_SAMPLE ? { id, ...beforeBand, f: before.f, n: before.n } : null

  const result = compareReleases(counts(own), before, MIN_SAMPLE)
  if (result.verdict === 'too_few_a') return { sentence: { kind: 'none' }, line }
  if (result.verdict === 'too_few_b' || !line) return { sentence: { kind: 'too-few', id }, line: null }
  if (result.verdict === 'same') return { sentence: { kind: 'same', id }, line }
  return {
    sentence: { kind: result.verdict, id, points: result.points as number, tiny: result.tiny },
    line,
  }
}

/**
 * A release has no adoption or device count while its 14 days hold no active device (it was published after the
 * estimate day, so devices haven't reported it yet), or when nobody was active that day at all.
 */
export function noCount(
  summary: Pick<ReleaseSummary, 'adoptionPercent' | 'activeDeviceDays' | 'adoptionDay'>,
  createdAt?: string,
): boolean {
  if (summary.adoptionPercent === null) return true
  if (createdAt && createdAt.slice(0, 10) > summary.adoptionDay) return true
  return summary.activeDeviceDays === 0
}
