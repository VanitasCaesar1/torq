import { describe, expect, test } from 'bun:test'
import type { ErrorGroup } from 'torq-protocol'
import { dayRange, detailLine, sampleText, topText } from './error-groups'

const group = (over: Partial<ErrorGroup> = {}): ErrorGroup => ({
  key: [3217, 3301],
  top: 3217,
  sample: [3217, 3301],
  reports: 214,
  failed: 41,
  err: 0,
  firstDay: '2026-12-09',
  lastDay: '2026-12-11',
  ...over,
})

describe('a group’s top line', () => {
  test('is the source position, or the bytecode offset without one', () => {
    expect(topText(3930, { source: 'src/cart.ts', line: 7, column: 37 })).toBe('src/cart.ts:7:37')
    expect(topText(3217, null)).toBe('bytecode 3217')
    expect(topText(3217, undefined)).toBe('bytecode 3217')
  })
})

describe('a group’s detail line', () => {
  test('has reports, devices whose update ended, and days', () => {
    expect(detailLine(group()).replace(/ /g, ' ')).toMatch(/^214 reports · ended the update on 41 devices · .*11/)
  })

  test('leaves out the middle part when no update ended', () => {
    expect(detailLine(group({ failed: 0 })).split(' · ')).toHaveLength(2)
  })

  test('says "at most" for a group that took over an evicted slot', () => {
    expect(detailLine(group({ err: 12 }))).toStartWith('at most 214 reports')
    expect(detailLine(group({ reports: 1, failed: 1 }))).toStartWith('1 report · ended the update on 1 device')
  })
})

describe('the days a group was seen', () => {
  test('one day, a run inside a month, and a run across two', () => {
    expect(dayRange('2026-12-09', '2026-12-09')).toMatch(/9/)
    const inside = dayRange('2026-12-09', '2026-12-11')
    expect(inside).toMatch(/9/)
    expect(inside).toMatch(/11/)
    expect(inside.match(/Dec/g)).toHaveLength(1)
    const across = dayRange('2026-11-30', '2026-12-02')
    expect(across).toMatch(/Nov/)
    expect(across).toMatch(/Dec/)
  })
})

describe('the sample as text', () => {
  test('one frame a line, with the position where the map has one', () => {
    expect(sampleText([3930, 4037], [{ source: 'src/cart.ts', line: 7, column: 37 }, null])).toBe(
      'at src/cart.ts:7:37\nat 4037',
    )
  })

  test('is offsets alone without a map', () => {
    expect(sampleText([3217, 3301], [])).toBe('at 3217\nat 3301')
  })
})
