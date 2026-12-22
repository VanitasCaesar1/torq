import { describe, expect, test } from 'bun:test'
import { addPicture } from './memory'

describe('the small pictures', () => {
  test('stay in the order of time', () => {
    const all: { at: number }[] = []
    for (const at of [3, 1, 2]) addPicture(all, { at })
    expect(all.map((picture) => picture.at)).toEqual([1, 2, 3])
  })

  test('are thinned out when full, so that what stays spans the whole session', () => {
    const all: { at: number }[] = []
    for (let at = 0; at < 3000; at++) addPicture(all, { at })
    expect(all.length).toBeLessThanOrEqual(900)
    expect([all[0]?.at, all.at(-1)?.at]).toEqual([0, 2999])
    const gaps = all.slice(1).map((picture, index) => picture.at - (all[index] as { at: number }).at)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(8)
  })
})
