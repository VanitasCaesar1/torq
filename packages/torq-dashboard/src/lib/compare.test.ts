import { describe, expect, test } from 'bun:test'
import type { PreviousRelease, ReleaseSummary } from 'torq-protocol'
import { compare, counts, dayRateOf, jsErrorsPer1000, pickerOptions, rateOf, verdictOf, verdictText } from './compare'

function summary(applied: number, failed: number, incompatible = 0): ReleaseSummary {
  return {
    releaseId: 'r',
    embedded: false,
    downloaded: 0,
    applied,
    activeDeviceDays: 0,
    failed,
    incompatible,
    failureRate: null,
    notYetRun: null,
    adoptionPercent: null,
    adoptionDay: '2026-12-04',
    notMarked: 0,
    failedJsError: 0,
    hookNotRun: 0,
    warnings: [],
  }
}
const previous = (applied: number, failed: number): PreviousRelease => ({
  id: '01JF8K3PXXXXXXXXXXXXXXXXXX',
  state: 'live',
  summary: summary(applied, failed),
})

describe('counts', () => {
  test('incompatible failures are left out of both numbers', () => {
    expect(counts(summary(90, 15, 5))).toEqual({ f: 10, n: 100 })
  })
})

describe('the comparison table (Numbers the console shows)', () => {
  test('no previous release: no sentence, no line', () => {
    expect(compare(summary(477, 31), null)).toEqual({ sentence: { kind: 'none' }, line: null })
  })

  test('this release under 20 launches: no sentence, but the previous release is drawn when it has 20', () => {
    const result = compare(summary(8, 3), previous(5490, 22))
    expect(result.sentence).toEqual({ kind: 'none' })
    expect(result.line?.n).toBe(5512)
  })

  test('this release with no count yet: no sentence', () => {
    expect(compare(summary(0, 0), previous(5490, 22)).sentence).toEqual({ kind: 'none' })
  })

  test('the previous release under 20 launches: too few, and no line', () => {
    const result = compare(summary(477, 31), previous(10, 2))
    expect(result.sentence).toEqual({ kind: 'too-few', id: '01JF8K3PXXXXXXXXXXXXXXXXXX' })
    expect(result.line).toBeNull()
  })

  test('both samples large and the intervals overlap: no clear difference', () => {
    const result = compare(summary(497, 3), previous(5400, 22))
    expect(result.sentence.kind).toBe('same')
    expect(result.line).not.toBeNull()
  })

  test('this lower bound above the previous upper bound: points higher, from the unrounded rates', () => {
    const result = compare(summary(477, 31), previous(5490, 22))
    const own = rateOf(31, 508)!
    const before = rateOf(22, 5512)!
    expect(own.lower).toBeGreaterThan(before.upper)
    expect(result.sentence.kind).toBe('higher')
    if (result.sentence.kind === 'higher') {
      expect(result.sentence.points).toBeCloseTo(own.rate - before.rate, 10)
      expect((own.rate - before.rate).toFixed(1)).toBe('5.7')
      expect(result.sentence.tiny).toBe(false)
    }
  })

  test('this upper bound below the previous lower bound: points lower', () => {
    const result = compare(summary(4990, 10), previous(4400, 600))
    expect(result.sentence.kind).toBe('lower')
    if (result.sentence.kind === 'lower') expect(result.sentence.points).toBeGreaterThan(10)
  })

  test('exactly 20 launches on each side is enough to compare', () => {
    expect(compare(summary(17, 3), previous(17, 3)).sentence.kind).toBe('same')
    expect(compare(summary(17, 2), previous(17, 3)).sentence.kind).toBe('none')
  })

  test('a stopped or paused release is still compared', () => {
    const result = compare(summary(477, 31), { ...previous(5490, 22), state: 'paused' })
    expect(result.sentence.kind).toBe('higher')
  })
})

describe('jsErrorsPer1000', () => {
  test('is errors times 1,000 over active device-days', () => {
    expect(jsErrorsPer1000({ jsErrors: 3, activeDeviceDays: 2000 })).toBe(1.5)
  })
  test('is null when nobody was active', () => {
    expect(jsErrorsPer1000({ jsErrors: 3, activeDeviceDays: 0 })).toBeNull()
  })
})

describe('verdictOf', () => {
  test('is too_few_a under 20 launches on the first side, before the second is looked at', () => {
    expect(verdictOf({ f: 1, n: 12 }, { f: 1, n: 5 }).verdict).toBe('too_few_a')
  })
  test('is too_few_b under 20 launches on the second', () => {
    expect(verdictOf({ f: 1, n: 500 }, { f: 1, n: 12 }).verdict).toBe('too_few_b')
  })
  test('is higher when the intervals do not overlap and a is worse', () => {
    const result = verdictOf({ f: 31, n: 508 }, { f: 22, n: 5512 })
    expect(result.verdict).toBe('higher')
    expect(result.points).toBeCloseTo(5.7, 1)
  })
  test('is lower the other way round, and same when the intervals overlap', () => {
    expect(verdictOf({ f: 22, n: 5512 }, { f: 31, n: 508 }).verdict).toBe('lower')
    expect(verdictOf({ f: 5, n: 100 }, { f: 6, n: 100 }).verdict).toBe('same')
  })
})

describe('dayRateOf', () => {
  test('is a percentage, or null without launches', () => {
    expect(dayRateOf({ f: 1, n: 4 })).toBe(25)
    expect(dayRateOf({ f: 0, n: 0 })).toBeNull()
  })
})

describe('pickerOptions', () => {
  test('keeps the current release in the list when the channel list does not hold it', () => {
    expect(pickerOptions([{ id: 'x' }], { id: 'y' }).map((r) => r.id)).toEqual(['y', 'x'])
    expect(pickerOptions([{ id: 'x' }], { id: 'x' }).map((r) => r.id)).toEqual(['x'])
    expect(pickerOptions([{ id: 'x' }], undefined).map((r) => r.id)).toEqual(['x'])
  })
})

describe('verdictText', () => {
  const rel = (id: string, label: number | null) => ({ id, label }) as never
  const c = (f: number, n: number) => ({ f, n, downloads: 0, jsErrors: 0, activeDeviceDays: 0, notMarked: 0 })
  test('names each release by its label and says the difference in points', () => {
    expect(verdictText(rel('a', 22), c(31, 508), rel('b', 21), c(22, 5512))).toBe(
      'v22 fails more often than v21: 5.7 points higher.',
    )
    expect(verdictText(rel('a', 21), c(22, 5512), rel('b', 22), c(31, 508))).toMatch(
      /fails less often than v22: 5\.7 points lower/,
    )
  })
  test('says there is no clear difference, and names the side with too few launches', () => {
    expect(verdictText(rel('a', 22), c(5, 100), rel('b', 21), c(6, 100))).toBe(
      'No clear difference between v22 and v21.',
    )
    expect(verdictText(rel('01JG8Q2MXXXX', null), c(1, 12), rel('b', 21), c(1, 500))).toBe(
      'Too few launches on 01JG8Q2M… to compare (12 of 20).',
    )
    expect(verdictText(rel('a', 22), c(1, 500), rel('b', 21), c(1, 12))).toBe(
      'Too few launches on v21 to compare (12 of 20).',
    )
  })
})
