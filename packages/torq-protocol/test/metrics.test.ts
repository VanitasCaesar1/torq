import { describe, expect, test } from 'bun:test'
import { activeOnDay, wilson, type InsightsRow } from '../src'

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
