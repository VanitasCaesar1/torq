/** The experiment page's numbers and sentences: the verdicts, the split check and the rate columns. */
import type { ArmCounts, Experiment, ExperimentView, SplitReason } from 'torq-protocol'
import { copy } from '@/copy'
import { armName } from '@/lib/experiments'
import { EMPTY, formatInt, formatRate, shortId } from '@/lib/format'

// ---- Numbers ------------------------------------------------------------------------------------------------------

/** JavaScript errors per 1,000 active device-days; null when no device was active. */
export const errorsPerThousand = (counts: Pick<ArmCounts, 'jsErrors' | 'activeDeviceDays'>): number | null =>
  counts.activeDeviceDays === 0 ? null : (counts.jsErrors * 1000) / counts.activeDeviceDays

/** "0.4", "12.3" or "—": one decimal, so a small number still reads as a number. */
export function formatPerThousand(value: number | null): string {
  if (value === null) return EMPTY
  return new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value)
}

// ---- Verdicts and the split check ----------------------------------------------------------------------------------

/** The lines of text under the Panel. `a` is the arm and `b` the one it is compared against. */
export function verdictLines(view: ExperimentView, minSample: number): string[] {
  const name = (id: string) => {
    const arm = view.experiment.arms.find((x) => x.releaseId === id)
    return arm ? armName(arm) : shortId(id)
  }
  const launches = (id: string) => view.arms.find((x) => x.releaseId === id)?.counts.n ?? 0
  return view.verdicts.map(({ a, b, result }) => {
    switch (result.verdict) {
      case 'higher':
        return copy.experiment.verdict.higher(name(a), name(b), result.points ?? 0, result.tiny)
      case 'lower':
        return copy.experiment.verdict.lower(name(a), name(b), result.points ?? 0, result.tiny)
      case 'same':
        return copy.experiment.verdict.same(name(a), name(b))
      case 'too_few_a':
        return copy.experiment.verdict.tooFew(name(a), launches(a), minSample)
      case 'too_few_b':
        return copy.experiment.verdict.tooFew(name(b), launches(b), minSample)
    }
  })
}

/** The split check's reason as the screen words it; null for an ended experiment, which says nothing. */
export function splitReasonText(reason: SplitReason): string | null {
  switch (reason.kind) {
    case 'arm_paused':
      return copy.experiment.split.paused(reason.label)
    case 'arm_stopped':
      return copy.experiment.split.stopped(reason.label)
    case 'too_few':
      return copy.experiment.split.tooFew
    case 'ended':
      return null
  }
}

/** When the check ran and found the split uneven: the arm furthest from its weight, in a sentence. */
export function unevenText(experiment: Experiment, shares: number[]): string {
  let worst = 0
  let gap = -1
  experiment.arms.forEach((arm, i) => {
    const off = Math.abs((shares[i] ?? 0) * 100 - arm.weight)
    if (off > gap) {
      gap = off
      worst = i
    }
  })
  const arm = experiment.arms[worst]!
  return copy.experiment.split.uneven(armName(arm), Math.round((shares[worst] ?? 0) * 100), arm.weight)
}

/** A rate for a column: `6.1%`; "3 of 11" below the sample the verdict needs; "—" with no launches. */
export function rateText(counts: Pick<ArmCounts, 'f' | 'n'>, minSample: number): string {
  if (counts.n === 0) return EMPTY
  if (counts.n < minSample) return `${formatInt(counts.f)} of ${formatInt(counts.n)}`
  return formatRate((counts.f / counts.n) * 100)
}
