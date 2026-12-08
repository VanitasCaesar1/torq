import { describe, expect, test } from 'bun:test'
import type { ReleaseListItem } from 'torq-protocol'
import {
  devicesOn,
  enableEstimate,
  needsTyping,
  pauseEstimate,
  raiseEstimate,
  rollbackToEstimate,
  rollbackToStoreEstimate,
  roundN,
  stopEstimate,
  stopTarget,
  unpauseEstimate,
  type Basis,
} from './estimates'

const DAY = '2026-12-04'

/** A release with `active` devices on the estimate day, out of a channel total of `total`. */
function release(
  seq: number,
  active: number | null,
  over: Partial<ReleaseListItem> = {},
  total = 10_000,
): ReleaseListItem {
  return {
    seq,
    id: `release-${seq}`,
    label: seq,
    appId: 'my-app',
    platform: 'ios',
    channel: 'production',
    frameworkId: 'fw',
    manifest: '{}',
    signature: '',
    bundleSha256: '',
    bundleSize: 1,
    rolloutPercent: 100,
    enabled: true,
    paused: false,
    message: null,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: null,
    state: 'live',
    openAlert: null,
    summary: {
      releaseId: `release-${seq}`,
      embedded: false,
      downloaded: 0,
      applied: 0,
      activeDeviceDays: active ?? 0,
      failed: 0,
      incompatible: 0,
      failureRate: null,
      notYetRun: null,
      adoptionPercent: active === null ? null : (active / total) * 100,
      adoptionDay: DAY,
      notMarked: 0,
      failedJsError: 0,
      hookNotRun: 0,
      warnings: [],
    },
    ...over,
  }
}

const basis = (releases: ReleaseListItem[], total = 10_000): Basis => ({ day: DAY, total, releases })

describe('device counts (D18)', () => {
  test('A(r) is the share of the day total, as a whole number of devices', () => {
    expect(devicesOn(basis([]), release(3, 412))).toBe(412)
  })

  test('a release published after the day has no count', () => {
    const fresh = release(4, null, { createdAt: '2026-12-05T06:00:00.000Z' })
    expect(devicesOn(basis([fresh]), fresh)).toBeNull()
    expect(pauseEstimate(basis([fresh]), fresh)).toEqual({ n: null, exact: null })
  })

  test('an older release nobody ran that day has a count of 0, not "no count"', () => {
    // A June release with no active device on the day, beside one with half the channel.
    const idle = release(2, 0, { createdAt: '2026-06-01T00:00:00.000Z' })
    const busy = release(3, 5000)
    const channel = basis([busy, idle])
    expect(devicesOn(channel, idle)).toBe(0)
    expect(stopEstimate(channel, idle)).toEqual({ n: 0, exact: 0 })
    // The sums that include it keep their number, and so the rollback dialogs don't fall back to "no count".
    expect(rollbackToStoreEstimate(channel)).toEqual({ n: 5000, exact: 5000 })
    expect(rollbackToEstimate(channel, idle)).toEqual({ n: 5000, exact: 5000 })
  })

  test('a release with no adoption share, published before the day, counts as 0', () => {
    const quiet = release(2, null, { createdAt: '2026-06-01T00:00:00.000Z' })
    expect(devicesOn(basis([quiet]), quiet)).toBe(0)
  })

  test('raise: ⌈C × (q − p) / 100⌉', () => {
    expect(raiseEstimate(basis([]), 10, 50).exact).toBe(4000)
    expect(raiseEstimate(basis([], 12_345), 10, 11).exact).toBe(124)
    expect(raiseEstimate(basis([]), 10, 10).exact).toBe(0)
  })

  test('pause: A(r)', () => {
    const r = release(3, 412)
    expect(pauseEstimate(basis([r]), r)).toEqual({ n: 412, exact: 412 })
  })

  test('unpause at p%: max(0, ⌈C × p / 100⌉ − A(r)), and never negative', () => {
    const r = release(3, 412, { rolloutPercent: 25 })
    expect(unpauseEstimate(basis([r]), r).exact).toBe(2500 - 412)
    const full = release(3, 3000, { rolloutPercent: 25 })
    expect(unpauseEstimate(basis([full]), full).exact).toBe(0)
  })

  test('re-enable at p%: ⌈C × p / 100⌉, with no count of its own needed', () => {
    const stopped = release(3, null, { rolloutPercent: 10, enabled: false })
    expect(enableEstimate(basis([stopped]), stopped).exact).toBe(1000)
  })

  test('stop: A(r), and the release devices land on is the newest older live one on the same framework id', () => {
    const live = release(2, 100)
    const paused = release(3, 100, { paused: true })
    const otherFramework = release(4, 100, { frameworkId: 'other' })
    const stopped = release(5, 100, { enabled: false })
    const target = release(6, 412, { rolloutPercent: 10 })
    const b = basis([target, stopped, otherFramework, paused, live])
    expect(stopEstimate(b, target).exact).toBe(412)
    expect(stopTarget(b, target)?.id).toBe(live.id)
    expect(stopTarget(basis([target]), target)).toBeNull()
  })

  test('roll back to t: the sum of A(r) over enabled releases newer than t', () => {
    const t = release(1, 3000)
    const stopped = release(2, 900, { enabled: false })
    const a = release(3, 500)
    const b = release(4, 412)
    const base = basis([b, a, stopped, t])
    expect(rollbackToEstimate(base, t).exact).toBe(912)
    expect(rollbackToStoreEstimate(base).exact).toBe(3912)
  })

  test('one release without a count makes a sum unknown', () => {
    const t = release(1, 3000)
    const fresh = release(2, null, { createdAt: '2026-12-05T06:00:00.000Z' })
    expect(rollbackToEstimate(basis([fresh, t]), t)).toEqual({ n: null, exact: null })
  })
})

describe('rounding', () => {
  test('numbers up to 1,000 are shown as they are, larger ones to two significant figures', () => {
    expect(roundN(412)).toBe(412)
    expect(roundN(1000)).toBe(1000)
    expect(roundN(2268)).toBe(2300)
    expect(roundN(3870)).toBe(3900)
    expect(roundN(15_449)).toBe(15_000)
    expect(roundN(1_049)).toBe(1_000)
  })
})

describe('type to confirm', () => {
  const b = basis([], 10_000)
  test('over 1,000, over half of C, or unknown', () => {
    expect(needsTyping(b, { n: 412, exact: 412 })).toBe(false)
    expect(needsTyping(b, { n: 1000, exact: 1000 })).toBe(false)
    expect(needsTyping(b, { n: 1100, exact: 1001 })).toBe(true)
    expect(needsTyping(basis([], 600), { n: 400, exact: 400 })).toBe(true)
    expect(needsTyping(basis([], 600), { n: 300, exact: 300 })).toBe(false)
    expect(needsTyping(b, { n: null, exact: null })).toBe(true)
  })

  test('the rounded number never decides it', () => {
    // 1,004 shows as "about 1,000" but is over 1,000.
    expect(needsTyping(b, { n: roundN(1004), exact: 1004 })).toBe(true)
  })
})
