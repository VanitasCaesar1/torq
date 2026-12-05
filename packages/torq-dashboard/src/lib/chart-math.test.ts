import { describe, expect, test } from 'bun:test'
import { cluster, failureAxis, failureYMax, labelIndexes, niceAxis, spreadLabels, ticksBelow } from './chart-math'

describe('the failure-rate y maximum', () => {
  test('is twice the threshold when the data is lower', () => {
    expect(failureYMax({ threshold: 5, rates: [1, 2], uppers: [3, 4], previous: null })).toEqual({
      max: 10,
      capped: false,
    })
  })

  test('takes the 5% default while there is no threshold', () => {
    expect(failureYMax({ threshold: null, rates: [], uppers: [], previous: null }).max).toBe(10)
  })

  test('grows with 1.2 times the highest rate and the highest upper bound', () => {
    expect(failureYMax({ threshold: 5, rates: [9], uppers: [12.5], previous: null }).max).toBeCloseTo(12.5)
    expect(failureYMax({ threshold: 5, rates: [11], uppers: [12], previous: null }).max).toBeCloseTo(13.2)
  })

  test('without and with the previous release: 1.2 times its rate counts only when it is the largest', () => {
    const base = { threshold: 5, rates: [2], uppers: [4] }
    expect(failureYMax({ ...base, previous: null }).max).toBe(10)
    expect(failureYMax({ ...base, previous: 0.4 }).max).toBe(10)
    expect(failureYMax({ ...base, previous: 9 }).max).toBeCloseTo(10.8)
  })

  test('is capped at four times the threshold, and says so', () => {
    expect(failureYMax({ threshold: 5, rates: [30], uppers: [40], previous: null })).toEqual({ max: 20, capped: true })
  })

  test('the axis rounds up to a gridline unless that passes the cap', () => {
    expect(failureAxis({ threshold: 5, rates: [2], uppers: [4], previous: null })).toMatchObject({
      max: 10,
      ticks: [2.5, 5, 7.5, 10],
    })
    expect(failureAxis({ threshold: 5, rates: [30], uppers: [40], previous: null }).max).toBe(20)
    expect(failureAxis({ threshold: 5, rates: [9], uppers: [12.5], previous: null }).max).toBe(15)
  })
})

describe('axes', () => {
  test('a nice axis has at most four lines above 0', () => {
    for (const max of [0.4, 7, 34, 310, 412, 1200, 99999]) {
      const { top, ticks } = niceAxis(max)
      expect(top).toBeGreaterThanOrEqual(max)
      expect(ticks.length - 1).toBeLessThanOrEqual(4)
      expect(ticks[0]).toBe(0)
    }
  })

  test('ticks below a fixed top', () => {
    expect(ticksBelow(20)).toEqual([0, 5, 10, 15, 20])
  })

  test('x labels: at most six, always the first and last', () => {
    expect(labelIndexes(90)).toHaveLength(6)
    expect(labelIndexes(90)[0]).toBe(0)
    expect(labelIndexes(90).at(-1)).toBe(89)
    expect(labelIndexes(3)).toEqual([0, 1, 2])
    expect(labelIndexes(1)).toEqual([0])
  })

  test('x labels: equal steps when some count of four or more divides the days', () => {
    expect(labelIndexes(7)).toEqual([0, 2, 4, 6])
    expect(labelIndexes(7, 3)).toEqual([0, 3, 6])
    expect(labelIndexes(11)).toEqual([0, 2, 4, 6, 8, 10])
  })
})

describe('marks and labels', () => {
  test('marks closer than the gap merge, centred on the newest', () => {
    const out = cluster(
      [
        { item: 'a', x: 100 },
        { item: 'b', x: 110 },
        { item: 'c', x: 200 },
      ],
      16,
    )
    expect(out.map((c) => c.items.length)).toEqual([2, 1])
    expect(out[0]?.x).toBe(110)
  })

  test('labels move apart but keep their order', () => {
    const out = spreadLabels([50, 52, 54], 16, 0, 200)
    expect(out[1]! - out[0]!).toBeGreaterThanOrEqual(16)
    expect(out[2]! - out[1]!).toBeGreaterThanOrEqual(16)
  })
})
