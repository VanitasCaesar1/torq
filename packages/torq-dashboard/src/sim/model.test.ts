import { describe, expect, test } from 'bun:test'
import type { Mark } from '../../../torq-cli/src/sim/host/protocol'
import { HEADLINES as GATE_HEADLINES } from '../../../torq-cli/src/sim/text'
import { shotTitle, SHOT_NAMES } from '../../../torq-cli/src/sim/report/data'
import { HEADLINES, SHOTS } from './copy'
import { picked } from './memory'
import { healthWindow, labelled, logLine, stretches, endedForIdleness, IDLE_MARK, runsOf } from './model'

const mark = (seconds: number, kind: Mark['kind'], text: string, tone: Mark['tone'] = null): Mark => ({
  ...{ n: seconds, at: seconds * 1000, kind, text, tone },
})

describe('the tape', () => {
  test('uses the words the gate uses', () => {
    expect(HEADLINES).toEqual(GATE_HEADLINES)
    expect(SHOTS).toEqual(Object.fromEntries(SHOT_NAMES.map((name) => [name, shotTitle(name)])))
  })

  test('has the 5 seconds that end at "healthy", or that run since the app opened on the update', () => {
    const marks = [
      mark(3, 'step', 'Opened the app, launch 1 of at most 3'),
      mark(9, 'step', 'The app downloaded the update'),
    ]
    expect(healthWindow(marks, true, 30_000)).toBeNull()
    marks.push(mark(12, 'step', 'Opened the app, launch 2 of at most 3'))
    expect(healthWindow(marks, true, 14_000)).toEqual({ from: 12_000, to: 14_000 })
    marks.push(mark(20, 'step', 'Healthy', 'good'))
    expect(healthWindow(marks, false, 30_000)).toEqual({ from: 15_000, to: 20_000 })
  })

  test('says who had the sim', () => {
    const marks = [
      mark(10, 'step', 'Healthy', 'good'),
      mark(20, 'agent', 'press'),
      mark(100, 'control', 'A person took over'),
      mark(130, 'control', 'The person handed back'),
    ]
    expect(stretches(marks, { kind: 'check', state: 'open' }, 140_000)).toEqual([
      { who: 'lock', from: 0, to: 10_000 },
      { who: 'none', from: 10_000, to: 20_000 },
      { who: 'agent', from: 20_000, to: 80_000 },
      { who: 'none', from: 80_000, to: 100_000 },
      { who: 'you', from: 100_000, to: 130_000 },
      { who: 'none', from: 130_000, to: 140_000 },
    ])
  })

  test('labels only the marks that have room, the result first', () => {
    const marks = [mark(1, 'step', 'Installed'), mark(2, 'step', 'Healthy', 'good'), mark(60, 'agent', 'press')]
    expect([...labelled(marks, 120_000, 600)]).toEqual([2])
  })

  test('shows the newest picture at or before each moment', () => {
    expect(picked([{ at: 20 }, { at: 5 }], [1, 10, 30])).toEqual([null, { at: 5 }, { at: 20 }])
  })

  test('reads a line of the log, and marks errors', () => {
    expect(logLine('12-22 16:08:32.104 4312 4330 E ReactNativeJS: TypeError: x')).toEqual({
      time: '16:08:32',
      text: 'ReactNativeJS: TypeError: x',
      bad: true,
    })
    expect(logLine('left out')).toEqual({ time: '', text: 'left out', bad: false })
  })
})

describe('what runs on the sim', () => {
  const step = (n: number, text: string): Mark => ({ n, at: n * 1000, kind: 'step', text, tone: null })
  const opened = [step(1, 'The app downloaded the update'), step(2, 'Opened the app, launch 2 of at most 3')]
  const of = (result: string | null, marks: Mark[] = opened, state = 'open') =>
    runsOf({ state, result: result === null ? null : { result } } as never, marks)

  test('is the update only when it is healthy, or was opened and has no result yet', () => {
    expect([of('healthy'), of(null)]).toEqual(['update', 'update'])
    expect([of('rolled_back'), of('refused')]).toEqual(['back', 'back'])
    expect([of('broken_before_update'), of('needs_store_build')]).toEqual(['build', 'build'])
    expect([of('inconclusive'), of(null, []), of(null, opened, 'starting')]).toEqual(['unknown', 'unknown', 'unknown'])
  })

  test('knows control ended for idleness by the last mark of control', () => {
    const control = (n: number, text: string): Mark => ({ n, at: n, kind: 'control', text, tone: null })
    expect(endedForIdleness([control(1, IDLE_MARK), step(2, 'x')])).toBe(true)
    expect(endedForIdleness([control(1, IDLE_MARK), control(2, 'A person took over')])).toBe(false)
  })
})
