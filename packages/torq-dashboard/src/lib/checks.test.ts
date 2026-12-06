import { describe, expect, test } from 'bun:test'
import { checksBanner, checksLate } from './checks'

const now = Date.UTC(2026, 11, 5, 12, 0)
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()

describe('checksBanner', () => {
  test('a deployment with no run yet says so', () => {
    expect(checksBanner({ lastOk: null }, now)).toEqual({ kind: 'never' })
  })
  test('a run within the hour shows nothing, and so does one exactly 60 minutes old', () => {
    expect(checksBanner({ lastOk: ago(14) }, now)).toBeNull()
    expect(checksBanner({ lastOk: ago(60) }, now)).toBeNull()
  })
  test('a run over 60 minutes old names its time', () => {
    expect(checksBanner({ lastOk: ago(61) }, now)).toEqual({ kind: 'late', since: new Date(now - 61 * 60_000) })
  })
})

describe('checksLate', () => {
  test('no run is not late', () => {
    expect(checksLate(null, now)).toBe(false)
  })
})
