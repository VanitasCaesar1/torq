import { describe, expect, test } from 'bun:test'
import { experimentDraw, inExperiment, inRollout, pickPrevious, type Positioned } from '../src'
import { uuid } from './helpers'

describe('inRollout', () => {
  const releaseId = uuid()

  test('is deterministic', async () => {
    const installId = uuid()
    const first = await inRollout(installId, releaseId, 37)
    for (let i = 0; i < 5; i++) expect(await inRollout(installId, releaseId, 37)).toBe(first)
  })

  test('0 includes nobody and 100 includes everybody', async () => {
    for (let i = 0; i < 50; i++) {
      const installId = uuid()
      expect(await inRollout(installId, releaseId, 0)).toBe(false)
      expect(await inRollout(installId, releaseId, 100)).toBe(true)
    }
  })

  test('raising the percent never removes a device', async () => {
    const ids = Array.from({ length: 2000 }, uuid)
    let previous = new Set<string>()
    for (const percent of [1, 5, 10, 25, 50, 75, 100]) {
      const current = new Set<string>()
      for (const id of ids) if (await inRollout(id, releaseId, percent)) current.add(id)
      for (const id of previous) expect(current.has(id)).toBe(true)
      previous = current
    }
  })

  test('puts 8-12% of 10,000 random ids in a 10% rollout', async () => {
    let count = 0
    for (let i = 0; i < 10_000; i++) if (await inRollout(uuid(), releaseId, 10)) count++
    expect(count).toBeGreaterThanOrEqual(800)
    expect(count).toBeLessThanOrEqual(1200)
  })

  test('different releases pick different subsets', async () => {
    const other = uuid()
    const ids = Array.from({ length: 1000 }, uuid)
    let same = 0
    for (const id of ids) {
      if ((await inRollout(id, releaseId, 50)) === (await inRollout(id, other, 50))) same++
    }
    expect(same).toBeLessThan(700)
  })
})

describe('experimentDraw and inExperiment', () => {
  const ids = Array.from({ length: 10_000 }, (_, i) => `id-${i}`)
  const draws = Promise.all(ids.map((id) => experimentDraw(id, 'exp-one')))

  test('the draw is deterministic, in 0 to 99, and differs by experiment', async () => {
    const a = await experimentDraw('id-1', 'exp-one')
    expect(await experimentDraw('id-1', 'exp-one')).toEqual(a)
    expect(a.gate).toBeGreaterThanOrEqual(0)
    expect(a.gate).toBeLessThan(100)
    expect(a.bucket).toBeGreaterThanOrEqual(0)
    expect(a.bucket).toBeLessThan(100)
    const other = await Promise.all(ids.slice(0, 200).map((id) => experimentDraw(id, 'exp-two')))
    const same = (await draws).slice(0, 200).filter((d, i) => d.bucket === other[i]?.bucket).length
    expect(same).toBeLessThan(40)
  })

  test('each arm of a 50/50 at 100% gets 48 to 52% of 10,000 ids', async () => {
    const all = await draws
    const one = all.filter((d) => inExperiment(d, 100, 0, 50)).length
    const two = all.filter((d) => inExperiment(d, 100, 50, 100)).length
    expect(one + two).toBe(10_000)
    expect(one).toBeGreaterThanOrEqual(4800)
    expect(one).toBeLessThanOrEqual(5200)
    expect(two).toBeGreaterThanOrEqual(4800)
    expect(two).toBeLessThanOrEqual(5200)
  })

  test('the percent gates the share of devices', async () => {
    const inside = (await draws).filter((d) => inExperiment(d, 20, 0, 100)).length
    expect(inside).toBeGreaterThanOrEqual(1800)
    expect(inside).toBeLessThanOrEqual(2200)
    expect((await draws).some((d) => inExperiment(d, 0, 0, 100))).toBe(false)
  })

  test('raising the percent from 20 to 50 moves no id between arms', async () => {
    const arm = (d: { gate: number; bucket: number }, percent: number) =>
      inExperiment(d, percent, 0, 50) ? 1 : inExperiment(d, percent, 50, 100) ? 2 : 0
    let added = 0
    for (const d of await draws) {
      const before = arm(d, 20)
      const after = arm(d, 50)
      if (before !== 0) expect(after).toBe(before)
      else if (after !== 0) added += 1
    }
    expect(added).toBeGreaterThan(2000)
  })

  test('a device matches at most one arm of a 3-arm split', async () => {
    const ranges: [number, number][] = [
      [0, 34],
      [34, 67],
      [67, 100],
    ]
    for (const d of await draws) {
      const matches = ranges.filter(([lo, hi]) => inExperiment(d, 100, lo, hi)).length
      expect(matches).toBe(1)
      expect(ranges.filter(([lo, hi]) => inExperiment(d, 60, lo, hi)).length).toBeLessThanOrEqual(1)
    }
  })
})

describe('pickPrevious', () => {
  const base = { app_id: 'app', platform: 'ios', channel: 'production', framework_id: 'fw', enabled: 1 }
  const at = (seq: number, experiment_id?: string | null): Positioned & { id: string } => ({
    id: `r${seq}`,
    seq,
    ...base,
    ...(experiment_id === undefined ? {} : { experiment_id }),
  })

  test('takes the highest lower seq on the same target that is enabled', () => {
    const list = [at(1), at(2), { ...at(3), enabled: 0 }, { ...at(4), framework_id: 'other' }, at(5)]
    expect(pickPrevious(at(5), list)?.id).toBe('r2')
    expect(pickPrevious(at(1), list)).toBeNull()
  })

  test('skips arms of the same experiment', () => {
    const list = [at(20), at(21, 'x1'), at(22, 'x1')]
    expect(pickPrevious(at(22, 'x1'), list)?.id).toBe('r20')
  })

  test('does not skip a winner of another experiment, or a release without one', () => {
    const list = [at(20), at(21, 'x1'), at(22, 'x1')]
    expect(pickPrevious(at(23, 'x2'), list)?.id).toBe('r22')
    expect(pickPrevious(at(23, null), list)?.id).toBe('r22')
    expect(pickPrevious(at(23), list)?.id).toBe('r22')
  })

  test('a release with no experiment does not skip candidates that have none', () => {
    expect(pickPrevious(at(3, null), [at(1, null), at(2, null)])?.id).toBe('r2')
  })
})
