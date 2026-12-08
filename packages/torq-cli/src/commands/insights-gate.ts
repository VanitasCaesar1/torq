import type { Platform, ReleaseSummary } from 'torq-protocol'
import { CliError } from '../errors'

/** The exit code of a command whose gate was met. 1 is already what every CLI error exits with. */
export const GATE_EXIT_CODE = 2

/** The default for `--min-launches`: the same sample the server's background checks ask for. */
export const DEFAULT_MIN_LAUNCHES = 50

export type GateMetric = 'failure-rate' | 'failed'

export interface GateCondition {
  metric: GateMetric
  /** `failure-rate`: a percentage from 0 to 100. `failed`: a count. */
  limit: number
  /** What the person typed, trimmed, such as `failure-rate>5`. */
  text: string
}

export type GateStatus = 'ok' | 'tripped' | 'too_few_launches'

export interface GateResult {
  /** Null when `--release` names a release that has no events on any selected platform. */
  platform: Platform | null
  releaseId: string
  /** The release's label (`v13`); null when the server sent none or the release has no rows yet. */
  label: number | null
  /** Applied plus failed, not counting `incompatible`: the failure rate's denominator. */
  launches: number
  status: GateStatus
  tripped: { condition: string; value: number }[]
}

const METRICS: readonly GateMetric[] = ['failure-rate', 'failed']

/** Parses the values of `--fail-if`. Throws a `CliError` with one clear line for anything it does not understand. */
export function parseConditions(values: readonly string[]): GateCondition[] {
  return values.map((raw) => {
    const text = raw.trim()
    const at = text.indexOf('>')
    if (at === -1) {
      throw new CliError(`--fail-if "${text}" is not a condition. Use failure-rate>N or failed>N, and quote the >`)
    }
    const metric = text.slice(0, at).trim()
    const number = text.slice(at + 1).trim()
    if (!(METRICS as readonly string[]).includes(metric)) {
      throw new CliError(`--fail-if "${text}": unknown metric "${metric}". Use failure-rate or failed`)
    }
    if (!/^\d+(\.\d+)?$/.test(number)) {
      throw new CliError(`--fail-if "${text}": N must be a number that is 0 or more`)
    }
    const limit = Number(number)
    if (metric === 'failed' && !Number.isInteger(limit)) {
      throw new CliError(`--fail-if "${text}": N must be a whole number of failed launches`)
    }
    if (metric === 'failure-rate' && limit > 100) {
      throw new CliError(`--fail-if "${text}": N is a percentage from 0 to 100`)
    }
    return { metric: metric as GateMetric, limit, text: `${metric}>${number}` }
  })
}

/** `ios v13 <id>`, or `ios <id>` when the server sent no label. A null platform is left out. */
export function releaseHeading(platform: Platform | null, label: number | null, releaseId: string): string {
  const where = platform === null ? '' : `${platform} `
  return `${where}${label === null ? '' : `v${label} `}${releaseId}`
}

/** Applied plus failed, not counting `incompatible`: what the failure rate is a share of. */
export function launchesOf(s: ReleaseSummary): number {
  return s.applied + s.failed - s.incompatible
}

/** The failure rate `torq insights` shows, as a percentage. Null with nothing applied or failed. */
function failureRatePercent(s: ReleaseSummary): number | null {
  // Rounded so that 7 failures of 100 (0.07 * 100 = 7.000000000000001) does not pass `failure-rate>7`.
  return s.failureRate === null ? null : Math.round(s.failureRate * 100 * 1e6) / 1e6
}

/** Whether one release meets any condition. A release with fewer launches than `minLaunches` is never tripped. */
export function evaluateRelease(
  conditions: readonly GateCondition[],
  minLaunches: number,
  platform: Platform | null,
  releaseId: string,
  summary: ReleaseSummary | null,
  label: number | null = null,
): GateResult {
  const launches = summary === null ? 0 : launchesOf(summary)
  if (summary === null || launches < minLaunches) {
    return { platform, releaseId, label, launches, status: 'too_few_launches', tripped: [] }
  }
  const tripped: GateResult['tripped'] = []
  for (const condition of conditions) {
    const value = condition.metric === 'failed' ? summary.failed - summary.incompatible : failureRatePercent(summary)
    if (value !== null && value > condition.limit) tripped.push({ condition: condition.text, value })
  }
  return { platform, releaseId, label, launches, status: tripped.length > 0 ? 'tripped' : 'ok', tripped }
}

/** The lines printed after the normal output: one per release that tripped or had too few launches to check. */
export function gateLines(results: readonly GateResult[], minLaunches: number): string[] {
  const lines: string[] = []
  for (const r of results) {
    const where = releaseHeading(r.platform, r.label, r.releaseId)
    if (r.status === 'too_few_launches') {
      lines.push(`gate: ${where}: too few launches (${r.launches} of ${minLaunches}), not checked`)
    }
    for (const trip of r.tripped) {
      const measured = trip.condition.startsWith('failure-rate')
        ? `${trip.value.toFixed(2)}% of ${r.launches} launches`
        : `${trip.value} failed launches`
      lines.push(`gate: ${where}: ${trip.condition} (measured ${measured})`)
    }
  }
  return lines
}
