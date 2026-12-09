import { describe, expect, test } from 'bun:test'
import { dayRate, eventsIn, lastDays, parseRange, reasonShares, rejectedShares } from './series'

describe('series', () => {
  test('a range is one of 7, 14, 30 and 90, and 14 by default', () => {
    expect(parseRange('30')).toBe(30)
    expect(parseRange('7')).toBe(7)
    expect(parseRange('45')).toBe(14)
    expect(parseRange(undefined)).toBe(14)
  })

  test('the last days of a longer list', () => {
    expect(lastDays([1, 2, 3, 4], 2)).toEqual([3, 4])
    expect(lastDays([1, 2], 7)).toEqual([1, 2])
  })

  test('a day with no launches has no rate', () => {
    expect(dayRate({ applied: 0, failed: 0, reasons: {} }).rate).toBeNull()
  })

  test('incompatible failures do not count toward the rate', () => {
    const point = dayRate({ applied: 90, failed: 15, reasons: { incompatible: 5, js_error: 10 } })
    expect(point.failures).toBe(10)
    expect(point.n).toBe(100)
    expect(point.rate).toBe(10)
    expect(point.lower!).toBeLessThan(10)
    expect(point.upper!).toBeGreaterThan(10)
  })

  test('rejected answers have their own list and their own shares, apart from the failure reasons', () => {
    const days: { reasons: Record<string, number>; rejectedReasons: Record<string, number> }[] = [
      { reasons: { js_error: 50 }, rejectedReasons: { unsigned: 3, bad_signature: 1 } },
      { reasons: {}, rejectedReasons: { unsigned: 4 } },
    ]
    expect(rejectedShares(days).map((s) => [s.reason, s.count])).toEqual([
      ['unsigned', 7],
      ['bad_signature', 1],
    ])
    expect(rejectedShares(days)[0]!.share).toBeCloseTo(7 / 8)
    expect(reasonShares(days).map((s) => s.reason)).toEqual(['js_error'])
    expect(rejectedShares([{ rejectedReasons: {} }])).toEqual([])
  })

  test('reasons add up across days, biggest first', () => {
    const shares = reasonShares([
      { reasons: { js_error: 12, not_marked: 4 } },
      { reasons: { js_error: 10, not_marked: 5 } },
    ])
    expect(shares.map((s) => [s.reason, s.count])).toEqual([
      ['js_error', 22],
      ['not_marked', 9],
    ])
    expect(shares[0]!.share).toBeCloseTo(22 / 31)
  })

  test('events inside the days shown', () => {
    const entry = (at: string) => ({
      id: 1,
      at,
      actor: 'admin-token',
      actorName: null,
      action: 'release.paused',
      target: 'r',
      channel: null,
      label: null,
      detail: null,
    })
    expect(
      eventsIn([entry('2026-11-30T10:00:00Z'), entry('2026-12-02T10:00:00Z')], ['2026-12-01', '2026-12-02']),
    ).toHaveLength(1)
  })
})
