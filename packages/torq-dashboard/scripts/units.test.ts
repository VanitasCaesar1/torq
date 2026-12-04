import { describe, expect, test } from 'bun:test'
import { dragOffset, exitTime } from '../src/components/ui/sheet-drag'
import { initialsOf, tintFor } from '../src/components/initials'
import { revealOrder } from '../src/components/region'
import {
  EMPTY,
  EN_DASH,
  MINUS,
  NBSP,
  formatInterval,
  formatInt,
  formatRate,
  shortId,
  withUnit,
} from '../src/lib/format'
import { formatClock, formatRelative } from '../src/lib/time'
import { motion } from '../src/motion.generated'

describe('motion tokens', () => {
  test('exits take about 70% of their enters', () => {
    expect(motion.durFastExit / motion.durFast).toBeCloseTo(0.7, 1)
    expect(motion.durBaseExit / motion.durBase).toBeCloseTo(0.7, 1)
    expect(motion.durSlowExit / motion.durSlow).toBeCloseTo(0.7, 1)
  })
})

describe('the bottom sheet', () => {
  test('follows the finger 1:1 downward', () => {
    expect(dragOffset(0)).toBe(0)
    expect(dragOffset(120)).toBe(120)
  })
  test('resists upward and never passes the overdrag', () => {
    expect(dragOffset(-48)).toBeCloseTo(-motion.sheetOverdrag / 2)
    expect(dragOffset(-100000)).toBeGreaterThan(-motion.sheetOverdrag)
    expect(dragOffset(-10)).toBeGreaterThan(dragOffset(-20))
  })
  test('the exit is never slower than the slow exit, nor faster than the floor', () => {
    expect(exitTime(1000, 0.1)).toBe(motion.durSlowExit)
    expect(exitTime(10, 10)).toBe(motion.sheetExitFloor)
    expect(exitTime(300, 2)).toBeGreaterThanOrEqual(motion.sheetExitFloor)
    expect(exitTime(300, 2)).toBeLessThanOrEqual(motion.durSlowExit)
  })
})

describe('regions reveal from the top down', () => {
  test('a ready box waits for every box above it', () => {
    expect(revealOrder([true, false, true])).toEqual([true, false, false])
    expect(revealOrder([false, true])).toEqual([false, false])
    expect(revealOrder([true, true])).toEqual([true, true])
  })
})

describe('initials', () => {
  test('takes the first and last word', () => {
    expect(initialsOf('Chakra Sen')).toBe('CS')
    expect(initialsOf('ada')).toBe('AD')
    expect(initialsOf('  ')).toBe('?')
  })
  test('a name always has the same tint, one of five', () => {
    expect(tintFor('Chakra Sen')).toBe(tintFor('Chakra Sen'))
    for (const name of ['a', 'b', 'Grace Hopper', 'Linus']) expect(tintFor(name)).toBeLessThan(5)
  })
})

describe('numbers', () => {
  test('use the minus sign, the en dash and a non-breaking space', () => {
    expect(formatInt(-1200, 'en-GB')).toBe(`${MINUS}1,200`)
    expect(formatRate(8.55, 'en-GB')).toMatch(/^8\.[56]%$/)
    expect(formatInterval(4.3, 8.5, 'en-GB')).toBe(`4.3${EN_DASH}8.5`)
    expect(withUnit(14, 'day', undefined, 'en-GB')).toBe(`14${NBSP}days`)
    expect(withUnit(1, 'day', undefined, 'en-GB')).toBe(`1${NBSP}day`)
    expect(EMPTY).toBe('—')
  })
  test('shortens an id to eight characters', () => {
    expect(shortId('01JQ8Z2M4K7XRT5N')).toBe('01JQ8Z2M…')
    expect(shortId('short')).toBe('short')
  })
})

describe('times', () => {
  const now = new Date('2026-12-05T10:42:00Z')
  test('under seven days are relative, older ones are dates', () => {
    expect(formatRelative(new Date('2026-12-05T08:42:00Z'), now, 'en-GB')).toMatch(/2 hr\. ago/)
    expect(formatRelative(new Date('2026-11-20T08:42:00Z'), now, 'en-GB')).toBe('20 Nov')
    expect(formatRelative(new Date('2025-11-20T08:42:00Z'), now, 'en-GB')).toBe('20 Nov 2025')
  })
  test('a clock time has two digits for the hour and the minute', () => {
    expect(formatClock(new Date('2026-12-05T09:05:00Z'), 'en-GB')).toMatch(/^\d\d:\d\d$/)
  })
})
