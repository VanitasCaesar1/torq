import { describe, expect, test } from 'bun:test'
import type { LiveMessage, Session } from '../../../torq-cli/src/sim/host/protocol'
import { CLOSE as GATE_CLOSE } from '../../../torq-cli/src/sim/host/protocol'
import { CLOSE, drives, LOG_LINES, phaseOf, reduce, START, type State } from './state'

const session = { id: '7f3k', state: 'open', createdAt: '2026-12-22T00:00:00.000Z' } as Session
const hello: LiveMessage = {
  t: 'hello',
  session,
  you: { view: 'v', may: 'control' },
  control: { by: 'nobody', you: false, stopping: false },
  settings: START.settings,
  marks: [{ n: 1, at: 0, kind: 'step', text: 'Installed', tone: null }],
  shots: [],
  log: ['a'],
  now: 5000,
}
const told = (state: State, message: LiveMessage): State => reduce(state, { type: 'message', message, at: 1000 })
const closed = (state: State, code: number, reason = ''): State =>
  reduce(state, { type: 'closed', code, reason, at: 2000 })

describe('the page state', () => {
  test('takes all it has from hello, and follows the gate after it', () => {
    let state = told(START, hello)
    expect([state.link, state.skew, phaseOf(state)]).toEqual(['live', 4000, 'nobody'])
    state = told(state, { t: 'control', by: 'person', you: true, stopping: true })
    expect([phaseOf(state), drives(state)]).toEqual(['stopping', false])
    state = told(state, { t: 'control', by: 'person', you: true, stopping: false })
    expect(drives(state)).toBe(true)
    state = told(state, { t: 'control', by: 'person', you: false, stopping: false })
    expect(phaseOf(state)).toBe('other')
    state = told(state, { t: 'setting', name: 'night', value: 'on' })
    state = told(state, { t: 'log', lines: ['b'] })
    expect([state.settings.night, state.log]).toEqual(['on', ['a', 'b']])
  })

  test('does not tell a mark twice, and keeps no log for a watcher', () => {
    let state = told(START, { ...hello, log: null })
    state = told(state, { t: 'mark', mark: hello.marks[0] as (typeof hello.marks)[number] })
    state = told(state, { t: 'log', lines: ['b'] })
    expect([state.marks.length, state.log]).toEqual([1, null])
  })

  test('knows what each close of the gate means', () => {
    expect(CLOSE).toEqual(GATE_CLOSE)
    const live = told(START, hello)
    expect(closed(live, 4401).link).toBe('link-ended')
    expect(closed(live, 4404).link).toBe('link-ended')
    expect(closed(live, 4409).link).toBe('old')
    expect(closed(live, 4408, '10 people are watching already').link).toBe('full')
    expect(closed(live, 4408, 'This browser has too many connections').link).toBe('tabs')
    const lost = closed(live, 1006)
    expect([lost.link, lost.lostAt, phaseOf(lost), drives(lost)]).toEqual(['lost', 2000, 'lost', false])
  })

  test('stays ended whatever the connection does', () => {
    const ended = told(told(START, hello), { t: 'session', session: { ...session, state: 'ended' } })
    expect(closed(ended, 4401)).toBe(ended)
  })
})

describe('what the page keeps', () => {
  test('is the last 500 lines of the log', () => {
    const lines = Array.from({ length: LOG_LINES + 1 }, (_, index) => `${index}`)
    let state = told(START, { ...hello, log: lines })
    expect([state.log?.length, state.log?.[0]]).toEqual([500, '1'])
    state = told(state, { t: 'log', lines: ['last'] })
    expect([state.log?.length, state.log?.[0], state.log?.at(-1)]).toEqual([500, '2', 'last'])
  })

  test('is that this page drove, until somebody else does', () => {
    let state = told(told(START, hello), { t: 'control', by: 'person', you: true, stopping: false })
    state = told(state, { t: 'control', by: 'nobody', you: false, stopping: false })
    expect(state.drove).toBe(true)
    state = told(state, { t: 'control', by: 'person', you: false, stopping: false })
    expect(state.drove).toBe(false)
  })
})
