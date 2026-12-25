import { expect, test } from 'bun:test'
import { laneEnvironment, shardsOf, TIMED } from './e2e-lanes'

test('the machines run every shard once between them', () => {
  for (const [machines, lanes] of [
    [1, 1],
    [6, 3],
    [4, 2],
  ] as const) {
    const all = Array.from({ length: machines }, (_, at) => shardsOf(at + 1, machines, lanes)).flat()
    expect(all.sort((a, b) => a - b)).toEqual(Array.from({ length: machines * lanes }, (_, at) => at + 1))
  }
})

test('two lanes of a machine share no port and no folder', () => {
  const [one, other] = [laneEnvironment('2', 0), laneEnvironment('8', 1)]
  for (const name of Object.keys(one).filter((key) => key !== 'TORQ_SCREENS_NO_BUILD'))
    expect(one[name]).not.toBe(other[name] as string)
})

test('the timed files are found by their whole name', () => {
  const timed = new RegExp(TIMED)
  expect(timed.test('sim-phone sim.spec.ts a double press')).toBe(true)
  expect(timed.test('screens-desktop actions.spec.ts the ActionBar')).toBe(true)
  expect(timed.test('screens-desktop inbox.spec.ts actions')).toBe(false)
})
