import { describe, expect, test } from 'bun:test'
import type { PreviousRelease, ReleaseSummary } from 'torq-protocol'
import { compare, counts, rateOf } from './compare'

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
