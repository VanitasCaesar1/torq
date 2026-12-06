import { describe, expect, test } from 'bun:test'
import { formatClockOrDate } from './time'

describe('formatClockOrDate', () => {
  const now = new Date(2026, 11, 5, 15, 0)
  test('a time today is just the clock', () => {
    expect(formatClockOrDate(new Date(2026, 11, 5, 10, 42), now, 'en-GB')).toBe('10:42')
  })
  test('an earlier day says which day', () => {
    expect(formatClockOrDate(new Date(2026, 11, 4, 10, 42), now, 'en-GB')).toBe('4 Dec, 10:42')
    expect(formatClockOrDate(new Date(2026, 8, 6, 10, 42), now, 'en-GB')).toBe('6 Sep, 10:42')
  })
  test('another year adds the year', () => {
    expect(formatClockOrDate(new Date(2025, 11, 31, 23, 5), now, 'en-GB')).toBe('31 Dec 2025, 23:05')
  })
})
