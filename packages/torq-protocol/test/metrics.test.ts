import { describe, expect, test } from 'bun:test'
import {
  MIN_SAMPLE,
  SPLIT_CRITICAL,
  activeOnDay,
  armCounts,
  compareReleases,
  experimentData,
  experimentView,
  splitCheck,
  summarize,
  wilson,
  type Experiment,
  type ExperimentRelease,
  type InsightsRow,
} from '../src'

const row = (releaseId: string, day: string, event: string, count: number, reason = ''): InsightsRow => ({
  releaseId,
  day,
  event,
  reason,
  count,
})

describe('activeOnDay', () => {
  test('sums each release id active events on that day only', () => {
    const rows = [
      row('r1', '2026-12-03', 'active', 30),
      row('r1', '2026-12-03', 'active', 5, 'x'),
      row('r1', '2026-12-02', 'active', 400),
      row('r1', '2026-12-03', 'applied', 99),
      row('r2', '2026-12-03', 'active', 10),
      row('embedded:myapp:ios:production', '2026-12-03', 'active', 60),
    ]
    expect(activeOnDay(rows, '2026-12-03')).toEqual(
      new Map([
        ['r1', 35],
        ['r2', 10],
        ['embedded:myapp:ios:production', 60],
      ]),
    )
  })

  test('an id with nothing active that day is 0, and no rows is an empty map', () => {
    const rows = [row('r1', '2026-12-02', 'active', 3), row('r2', '2026-12-03', 'downloaded', 8)]
    expect(activeOnDay(rows, '2026-12-03')).toEqual(
      new Map([
        ['r1', 0],
        ['r2', 0],
      ]),
    )
    expect(activeOnDay([], '2026-12-03').size).toBe(0)
  })
})

describe('wilson', () => {
  // Newcombe, R. G. (1998), "Two-sided confidence intervals for the single proportion: comparison of seven methods",
  // Statistics in Medicine 17(8):857-872, Table I, method 3 (Wilson score, no continuity correction), 95% level.
  // Those are published to four decimals.
  test.each([
    [81, 263, 0.2553, 0.3662],
    [15, 148, 0.0624, 0.1605],
    [0, 20, 0, 0.1611],
  ])('%i failures in %i matches the published interval', (f, n, lower, upper) => {
    const interval = wilson(f, n)
    expect(interval?.lower).toBeCloseTo(lower, 4)
    expect(interval?.upper).toBeCloseTo(upper, 4)
  })

  test('closed forms: none of n fails, all of n fail, and half', () => {
    const z2 = 1.96 * 1.96
    // f = 0: the interval is [0, z² / (n + z²)], and f = n mirrors it.
    expect(wilson(0, 10)).toEqual({ lower: 0, upper: expect.closeTo(z2 / (10 + z2), 10) })
    expect(wilson(10, 10)).toEqual({ lower: expect.closeTo(10 / (10 + z2), 10), upper: 1 })
    // f = n / 2 is symmetric about 1/2.
    const half = wilson(5, 10)
    expect((half?.lower ?? 0) + (half?.upper ?? 0)).toBeCloseTo(1, 12)
  })

  test('is null when n is 0 and refuses impossible counts', () => {
    expect(wilson(0, 0)).toBeNull()
    expect(() => wilson(3, 2)).toThrow(RangeError)
    expect(() => wilson(-1, 5)).toThrow(RangeError)
    expect(() => wilson(1, -5)).toThrow(RangeError)
  })

  test('stays inside 0 to 1 and widens as n shrinks', () => {
    for (const [f, n] of [
      [0, 1],
      [1, 1],
      [0, 1000],
      [1000, 1000],
      [3, 7],
    ] as const) {
      const interval = wilson(f, n)
      expect(interval?.lower).toBeGreaterThanOrEqual(0)
      expect(interval?.upper).toBeLessThanOrEqual(1)
      expect(interval?.lower).toBeLessThanOrEqual(f / n)
      expect(interval?.upper).toBeGreaterThanOrEqual(f / n)
    }
    const small = wilson(5, 50)
    const large = wilson(50, 500)
    expect((small?.upper ?? 0) - (small?.lower ?? 0)).toBeGreaterThan((large?.upper ?? 0) - (large?.lower ?? 0))
  })
})

describe('compareReleases', () => {
  test('MIN_SAMPLE is 20', () => {
    expect(MIN_SAMPLE).toBe(20)
  })

  test('too few launches on a is checked before b', () => {
    expect(compareReleases({ f: 1, n: 19 }, { f: 0, n: 5 }, 20)).toEqual({
      verdict: 'too_few_a',
      points: null,
      tiny: false,
    })
  })

  test('too few launches on b', () => {
    expect(compareReleases({ f: 31, n: 508 }, { f: 2, n: 10 }, 20)).toEqual({
      verdict: 'too_few_b',
      points: null,
      tiny: false,
    })
  })

  test('a sample of exactly minSample is enough', () => {
    expect(compareReleases({ f: 0, n: 20 }, { f: 0, n: 20 }, 20).verdict).toBe('same')
  })

  test('overlapping intervals are the same', () => {
    expect(compareReleases({ f: 3, n: 500 }, { f: 22, n: 5422 }, 20)).toEqual({
      verdict: 'same',
      points: null,
      tiny: false,
    })
  })

  test('a wholly above b is higher, by the unrounded points', () => {
    const result = compareReleases({ f: 31, n: 508 }, { f: 22, n: 5512 }, 20)
    expect(result.verdict).toBe('higher')
    expect(result.points).toBeCloseTo((31 / 508 - 22 / 5512) * 100, 10)
    expect(result.tiny).toBe(false)
  })

  test('a wholly below b is lower', () => {
    const result = compareReleases({ f: 22, n: 5512 }, { f: 31, n: 508 }, 20)
    expect(result.verdict).toBe('lower')
    expect(result.points).toBeCloseTo((31 / 508 - 22 / 5512) * 100, 10)
  })

  test('a difference that rounds to 0.0 is tiny', () => {
    const result = compareReleases({ f: 1_000_200_000, n: 10_000_000_000 }, { f: 1_000_000_000, n: 10_000_000_000 }, 20)
    expect(result.verdict).toBe('higher')
    expect(result.points).toBeCloseTo(0.002, 6)
    expect(result.tiny).toBe(true)
  })
})

describe('splitCheck', () => {
  const arm = (label: string, downloads: number, extra = {}) => ({
    label,
    weight: 50,
    downloads,
    enabled: true,
    paused: false,
    ...extra,
  })

  test('the critical values are the p = 0.001 ones', () => {
    expect(SPLIT_CRITICAL).toEqual({ 2: 10.828, 3: 13.816 })
  })

  test('a balanced split passes and reports shares', () => {
    expect(splitCheck([arm('v21', 1010), arm('v22', 990)])).toEqual({ ran: true, even: true, shares: [0.505, 0.495] })
  })

  test('61 / 39 over 2000 downloads is uneven', () => {
    expect(splitCheck([arm('v21', 1220), arm('v22', 780)])).toEqual({ ran: true, even: false, shares: [0.61, 0.39] })
  })

  test('two arms: the statistic 10.658 passes and 10.952 fails', () => {
    expect(splitCheck([arm('a', 1073), arm('b', 927)])).toMatchObject({ ran: true, even: true })
    expect(splitCheck([arm('a', 1074), arm('b', 926)])).toMatchObject({ ran: true, even: false })
  })

  test('three arms: the statistic 13.78 passes and 14.11 fails', () => {
    const three = (a: number, b: number, c: number) =>
      splitCheck([arm('a', a), arm('b', b), arm('c', c)].map((x) => ({ ...x, weight: 1 })))
    expect(three(1083, 917, 1000)).toMatchObject({ ran: true, even: true })
    expect(three(1084, 916, 1000)).toMatchObject({ ran: true, even: false })
  })

  test('weights apply: 80 / 20 with matching downloads is even', () => {
    expect(splitCheck([arm('a', 800, { weight: 80 }), arm('b', 200, { weight: 20 })])).toMatchObject({ even: true })
  })

  test('a paused arm, a stopped arm, too few downloads and an ended experiment do not run', () => {
    expect(splitCheck([arm('v21', 500), arm('v22', 500, { paused: true })])).toEqual({
      ran: false,
      reason: { kind: 'arm_paused', label: 'v22' },
    })
    expect(splitCheck([arm('v21', 500, { enabled: false }), arm('v22', 500)])).toEqual({
      ran: false,
      reason: { kind: 'arm_stopped', label: 'v21' },
    })
    expect(splitCheck([arm('v21', 10), arm('v22', 5)])).toEqual({
      ran: false,
      reason: { kind: 'too_few', expected: 7.5 },
    })
    expect(splitCheck([arm('v21', 500), arm('v22', 500)], true)).toEqual({ ran: false, reason: { kind: 'ended' } })
  })

  test('an expected count of exactly 8 runs', () => {
    expect(splitCheck([arm('a', 8), arm('b', 8)]).ran).toBe(true)
  })
})

describe('armCounts', () => {
  const rows = [
    row('r1', '2026-12-01', 'applied', 100),
    row('r1', '2026-12-01', 'failed', 10, 'js_error'),
    row('r1', '2026-12-01', 'failed', 4, 'incompatible'),
    row('r1', '2026-12-01', 'failed', 3, 'not_marked'),
    row('r1', '2026-12-01', 'downloaded', 130),
    row('r1', '2026-12-01', 'js_error', 25),
    row('r1', '2026-12-01', 'active', 400),
    row('r1', '2026-11-30', 'applied', 7),
    row('r1', '2026-12-05', 'applied', 9),
    row('r2', '2026-12-01', 'applied', 50),
  ]

  test('counts launches, failures, downloads, js_error events, active and not_marked for one release', () => {
    expect(armCounts(rows, 'r1', '2026-12-01', '2026-12-04')).toEqual({
      f: 13,
      n: 113,
      downloads: 130,
      jsErrors: 25,
      activeDeviceDays: 400,
      notMarked: 3,
    })
  })

  test('js_error events are apart from the failed js_error reason', () => {
    const counted = armCounts(rows, 'r1', '2026-12-01', '2026-12-01')
    const summary = summarize(rows, new Date('2026-12-02')).find((s) => s.releaseId === 'r1')
    expect(counted.jsErrors).toBe(25)
    expect(summary?.failedJsError).toBe(10 + 0)
  })

  test('days before since and after until are dropped', () => {
    expect(armCounts(rows, 'r1', '2026-12-01', '2026-12-04').n).toBe(113)
    expect(armCounts(rows, 'r1', '2026-11-30', '2026-12-05').n).toBe(113 + 7 + 9)
    expect(armCounts(rows, 'r1', '2026-12-02', '2026-12-03')).toEqual({
      f: 0,
      n: 0,
      downloads: 0,
      jsErrors: 0,
      activeDeviceDays: 0,
      notMarked: 0,
    })
  })
})

describe('experimentData and experimentView', () => {
  const release = (id: string, seq: number, extra: Partial<ExperimentRelease> = {}): ExperimentRelease => ({
    id,
    seq,
    label: seq,
    app_id: 'app',
    platform: 'ios',
    channel: 'production',
    framework_id: 'fw',
    enabled: 1,
    experiment_id: null,
    ...extra,
  })
  const experiment: Experiment = {
    id: 'x1',
    appId: 'app',
    platform: 'ios',
    channel: 'production',
    frameworkId: 'fw',
    name: 'checkout',
    state: 'running',
    percent: 20,
    arms: [
      { releaseId: 'a1', label: 21, weight: 50, enabled: true, paused: false },
      { releaseId: 'a2', label: 22, weight: 50, enabled: true, paused: false },
    ],
    outcome: null,
    winnerReleaseId: null,
    createdBy: 'me',
    startedAt: '2026-12-02T10:00:00.000Z',
    endedAt: null,
    endedBy: null,
  }
  const releases = [
    release('o1', 20),
    release('a1', 21, { experiment_id: 'x1' }),
    release('a2', 22, { experiment_id: 'x1' }),
  ]
  const rows = [
    row('a1', '2026-12-01', 'applied', 999),
    ...['a1', 'a2'].flatMap((id) => [
      row(id, '2026-12-02', 'downloaded', 1000),
      row(id, '2026-12-03', 'downloaded', 10),
      row(id, '2026-12-03', 'applied', id === 'a1' ? 1000 : 900),
      row(id, '2026-12-03', 'failed', id === 'a1' ? 10 : 110, 'js_error'),
      row(id, '2026-12-09', 'applied', 5),
    ]),
  ]

  test('the window starts the day it started and ends today; the outside release skips both arms', () => {
    const data = experimentData(experiment, releases, rows, '2026-12-04')
    expect(data.since).toBe('2026-12-02')
    expect(data.until).toBe('2026-12-04')
    expect(data.outside).toEqual({ releaseId: 'o1', label: 20 })
    expect(data.arms.map((a) => a.counts.n)).toEqual([1010, 1010])
    expect(data.days.map((d) => d.day)).toEqual(['2026-12-02', '2026-12-03', '2026-12-04'])
    expect(data.days[1]?.releases.a2?.f).toBe(110)
  })

  test('an ended experiment stops at its end day, and a long one shows its last 90 days', () => {
    const ended = { ...experiment, state: 'ended' as const, endedAt: '2026-12-03T08:00:00.000Z' }
    expect(experimentData(ended, releases, rows, '2026-12-09').until).toBe('2026-12-03')
    const old = { ...experiment, startedAt: '2026-01-01T00:00:00.000Z' }
    expect(experimentData(old, releases, rows, '2026-12-04').since).toBe('2026-09-06')
  })

  test('no release below the arms means the embedded bundle', () => {
    const data = experimentData(experiment, releases.slice(1), rows, '2026-12-04')
    expect(data.outside).toEqual({ releaseId: 'embedded', label: null })
  })

  test('the view has the later arm against the earlier, and the split check', () => {
    const view = experimentView(experimentData(experiment, releases, rows, '2026-12-04'), 20)
    expect(view.verdicts).toHaveLength(1)
    expect(view.verdicts[0]).toMatchObject({ a: 'a2', b: 'a1', result: { verdict: 'higher' } })
    expect(view.split).toMatchObject({ ran: true, even: true })
  })

  test('three arms are each compared with the first; a paused arm skips the split check', () => {
    const three: Experiment = {
      ...experiment,
      arms: [...experiment.arms, { releaseId: 'a3', label: 23, weight: 34, enabled: true, paused: true }],
    }
    const view = experimentView(
      experimentData(three, [...releases, release('a3', 23, { experiment_id: 'x1' })], rows, '2026-12-04'),
      20,
    )
    expect(view.verdicts.map((v) => [v.a, v.b])).toEqual([
      ['a2', 'a1'],
      ['a3', 'a1'],
    ])
    expect(view.verdicts[1]?.result.verdict).toBe('too_few_a')
    expect(view.split).toEqual({ ran: false, reason: { kind: 'arm_paused', label: 'v23' } })
  })
})
