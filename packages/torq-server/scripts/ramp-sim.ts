// The Monte Carlo of guarded-rollouts.md, section 2 ("How often a ramp holds and advances"). Run it with
//
//   bun packages/torq-server/scripts/ramp-sim.ts
//
// It takes about half a minute and is not part of the test suite. It is the source of truth for the figures in that
// section: it drives the server's own pure `evaluateRamps` (so the gates, the failure cap and the regression rule are the
// ones a deployment runs) with a mulberry32 generator seeded with 12345 for every cell, and prints the section's table
// and the variants its conclusions cite.
//
// The model of one step: launches arrive at a steady rate for a day and then stop, each fails with the true rate, the
// check looks every 15 minutes, and the comparison release failed 20 of 2,000 (1%). Defaults: threshold 5%, 50 launches,
// a 2-hour dwell, cap factor 3, floor 5. "Hold" and "advance" are the step's outcome within 72 hours; the rest are still
// waiting (on `rate_high` or `regression`). Once the launches stop and a day has passed, nothing a run reads changes, so
// a step still waiting then is still waiting at 72 hours, and the loop stops there.
import { compareReleases, rampCap } from 'torq-protocol'
import { evaluateRamps, type RampReadRow } from '../src/checks/ramp'

const RUNS = 4000
const SEED = 12345
const A = 16_000
const THRESHOLD = 0.05
const MIN_SAMPLE = 50
const DWELL_MINUTES = 120
const CHECK_MINUTES = 15
const DAY_MINUTES = 24 * 60
const T0 = Date.parse('2026-01-01T00:00:00.000Z')

/** mulberry32: a small seeded generator, so a figure in the document can be reproduced. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The three step sizes of CUJ 1 (`A` = 16,000): 1 point is about 6.7 launches an hour, 4 points 27, 20 points 133. */
const PLAN = [1, 5, 25, 100]
const STEPS = {
  small: { from: 0, percent: 1, index: 0 },
  mid: { from: 1, percent: 5, index: 1 },
  large: { from: 5, percent: 25, index: 2 },
} as const
type Size = keyof typeof STEPS

interface Cell {
  size: Size
  /** The share of launches that fail. */
  rate: number
  /** Forged healthy launches added for each real one. */
  flood?: number
  /** Real launches arrive this many times faster than the reference devices predict. */
  speed?: number
  /** `null` for a release with no comparison release. */
  comparison?: boolean
  /** The cap factor in force; the server's is 3. A lower one is applied on top of the server's rules. */
  capFactor?: number
  /** Count a regression as a hold, with no gap: the rule the design rejected (R23). */
  regressionHolds?: boolean
}

interface Outcome {
  hold: number
  advance: number
  waiting: number
  /** Minutes to a hold, one per held run. */
  holdMinutes: number[]
}

function row(over: Partial<RampReadRow>): RampReadRow {
  return {
    release_id: 'r',
    app_id: 'app',
    platform: 'ios',
    channel: 'production',
    framework_id: 'f',
    steps: JSON.stringify(PLAN),
    step: 0,
    dwell_minutes: DWELL_MINUTES,
    threshold: THRESHOLD,
    min_sample: MIN_SAMPLE,
    reference_devices: A,
    state: 'active',
    step_started_at: new Date(T0).toISOString(),
    step_from: 0,
    base_applied: 0,
    base_failed: 0,
    reason: 'new',
    detail: null,
    checked_at: null,
    op: 'op',
    created_by: 'sim',
    created_at: new Date(T0).toISOString(),
    seq: 2,
    label: 2,
    enabled: 1,
    paused: 0,
    rollout_percent: 1,
    release_created_at: new Date(T0).toISOString(),
    experiment_id: null,
    arm_running: 0,
    superseded: 0,
    total_applied: 0,
    total_failed: 0,
    comparison_id: null,
    comparison_label: null,
    comparison_applied: 0,
    comparison_failed: 0,
    stopped_by: null,
    stopped_at: null,
    unpaused_by: null,
    ...over,
  }
}

function simulate(cell: Cell): Outcome {
  const random = mulberry32(SEED)
  const { from, percent, index } = STEPS[cell.size]
  // Real launches an hour, as the reference devices predict them, times how much faster they really arrive.
  const perHour = ((A * (percent - from)) / 100 / 24) * (cell.speed ?? 1)
  const steps = JSON.stringify(PLAN)
  const withComparison = cell.comparison !== false
  const outcome: Outcome = { hold: 0, advance: 0, waiting: 0, holdMinutes: [] }

  for (let run = 0; run < RUNS; run++) {
    let launched = 0
    let applied = 0
    let failed = 0
    let result: 'hold' | 'advance' | 'waiting' = 'waiting'
    let minutes = 0
    for (minutes = CHECK_MINUTES; minutes <= 72 * 60; minutes += CHECK_MINUTES) {
      // Launches that arrived in this interval: the steady rate, for a day.
      const due = Math.floor((perHour * Math.min(minutes, DAY_MINUTES)) / 60)
      for (; launched < due; launched++) {
        if (random() < cell.rate) failed++
        else applied++
        applied += cell.flood ?? 0
      }
      const input = row({
        steps,
        step: index,
        step_from: from,
        total_applied: applied,
        total_failed: failed,
        rollout_percent: percent,
        ...(withComparison
          ? { comparison_id: 'c', comparison_label: 1, comparison_applied: 1980, comparison_failed: 20 }
          : {}),
      })
      const [change] = evaluateRamps({
        ramps: [input],
        now: new Date(T0 + minutes * 60_000),
      })
      if (change === undefined) throw new Error('no change')
      const n = applied + failed

      // Variants on top of the server's rules.
      const factor = cell.capFactor ?? 3
      const capFails =
        factor < 3 &&
        failed >=
          rampCap({
            referenceDevices: A,
            fromPercent: from,
            percent,
            threshold: (THRESHOLD * factor) / 3,
            elapsedMinutes: minutes,
          })
      const regressionHold =
        cell.regressionHolds === true &&
        withComparison &&
        compareReleases({ f: failed, n }, { f: 20, n: 2000 }, MIN_SAMPLE).verdict === 'higher'
      if (capFails || regressionHold || change.type === 'hold') {
        result = 'hold'
        break
      }
      if (change.type === 'advance' || change.type === 'done') {
        result = 'advance'
        break
      }
      // The launches stopped a day ago and the dwell is long past: what a run reads can no longer change.
      if (minutes > DAY_MINUTES + CHECK_MINUTES) break
    }
    outcome[result]++
    if (result === 'hold') outcome.holdMinutes.push(minutes)
  }
  return outcome
}

// ---- Output -------------------------------------------------------------------------------------------------------

/** A percentage of the runs, as the document prints it: one decimal, and the count when it is a few runs. */
function share(count: number): string {
  const of = `${count.toLocaleString('en-US')} of ${RUNS.toLocaleString('en-US')}`
  if (count === 0) return '0'
  if (count === RUNS) return '100'
  if (count >= RUNS - 3) return `100 (${of})`
  const percent = (count / RUNS) * 100
  return percent < 0.05 ? `0.0 (${of})` : percent.toFixed(1)
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0

function pair(outcome: Outcome): string {
  const text = `${share(outcome.hold)} / ${share(outcome.advance)}`
  return outcome.hold === RUNS ? `${text}, median ${median(outcome.holdMinutes)} min` : text
}

const RATES = [0.01, 0.02, 0.03, 0.05, 0.1, 0.15, 0.25, 1]
const pct = (rate: number) => `${rate * 100}%`

const started = Date.now()
console.log(`Ramp simulation: ${RUNS.toLocaleString('en-US')} runs per cell, mulberry32 seed ${SEED}.`)
console.log(
  `Threshold ${THRESHOLD * 100}%, ${MIN_SAMPLE} launches, ${DWELL_MINUTES / 60}-hour dwell, A = ${A.toLocaleString('en-US')}.`,
)
console.log('Comparison release: 20 failed of 2,000 (1%). Each figure is hold / advance, in percent of runs.\n')

console.log('Table: how often a step holds and advances')
console.log(
  '| True failure rate | Small step, 6.7 launches/h: hold / advance | Mid step, 27/h: hold / advance | Large step, 133/h: hold / advance | Mid step with a forged flood of 10× healthy launches: hold / advance |',
)
console.log('|---|---|---|---|---|')
for (const rate of RATES) {
  const cells = [
    simulate({ size: 'small', rate }),
    simulate({ size: 'mid', rate }),
    simulate({ size: 'large', rate }),
    simulate({ size: 'mid', rate, flood: 10 }),
  ]
  console.log(`| ${pct(rate)} | ${cells.map(pair).join(' | ')} |`)
}

console.log(
  '\nVariant: regression as a hold with no gap (rejected, R23), against a 1% predecessor. Hold %, mid and large step',
)
for (const rate of [0.01]) {
  const mid = simulate({ size: 'mid', rate, regressionHolds: true })
  const large = simulate({ size: 'large', rate, regressionHolds: true })
  console.log(`  true ${pct(rate)}: mid ${share(mid.hold)}, large ${share(large.hold)}`)
}
console.log('  The same releases under the rules above (regression a wait, with the 1-point gap):')
for (const rate of [0.01]) {
  const mid = simulate({ size: 'mid', rate })
  const large = simulate({ size: 'large', rate })
  console.log(`  true ${pct(rate)}: mid ${share(mid.hold)}, large ${share(large.hold)}`)
}

console.log(
  '\nVariant: a real regression on a large step (against a 1% predecessor), still waiting at 72 hours (percent of runs)',
)
for (const rate of [0.02, 0.03, 0.04, 0.05]) {
  const outcome = simulate({ size: 'large', rate })
  console.log(
    `  true ${pct(rate)}: waiting ${((outcome.waiting / RUNS) * 100).toFixed(1)}, hold ${share(outcome.hold)}, advance ${share(outcome.advance)}`,
  )
}

console.log('\nVariant: cap factor 2 and 3, mid step, real launches twice the estimate. Hold %')
for (const rate of [0.02, 0.03]) {
  const two = simulate({ size: 'mid', rate, speed: 2, capFactor: 2 })
  const three = simulate({ size: 'mid', rate, speed: 2, capFactor: 3 })
  console.log(`  true ${pct(rate)}: factor 2 ${share(two.hold)}, factor 3 ${share(three.hold)}`)
}

console.log('\nVariant: a forged flood of 10× healthy launches, by step size (hold / advance)')
console.log('| True failure rate | Small step | Mid step | Large step |')
console.log('|---|---|---|---|')
for (const rate of [0.05, 0.1, 0.15, 0.25, 1]) {
  const cells = (['small', 'mid', 'large'] as const).map((size) => simulate({ size, rate, flood: 10 }))
  console.log(`| ${pct(rate)} | ${cells.map(pair).join(' | ')} |`)
}

console.log('\nAt the threshold (5%) and over it, without forgery: held or still waiting, percent of runs')
for (const size of ['small', 'mid', 'large'] as const) {
  const outcome = simulate({ size, rate: 0.05 })
  console.log(`  ${size} step at 5%: ${(((RUNS - outcome.advance) / RUNS) * 100).toFixed(1)}`)
}
const tenth = simulate({ size: 'mid', rate: 0.1 })
const through = (tenth.advance / RUNS) ** 3
console.log(
  `  a 10%-failing release advanced from a mid step in ${((tenth.advance / RUNS) * 100).toFixed(1)}% of runs, so through three such steps in ${(through * 100).toFixed(2)}%`,
)

console.log(`\nDone in ${Math.round((Date.now() - started) / 1000)} seconds.`)
