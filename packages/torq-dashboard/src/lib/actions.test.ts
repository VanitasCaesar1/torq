import { describe, expect, test } from 'bun:test'
import { actionsFor, barFor } from './actions'

const rolling = { state: 'rolling_out', rolloutPercent: 10 } as const
const live = { state: 'live', rolloutPercent: 100 } as const
const paused = { state: 'paused', rolloutPercent: 10 } as const
const stopped = { state: 'stopped', rolloutPercent: 10 } as const
const on = { alert: false, canRollBack: true }
const alert = { alert: true, canRollBack: true }

describe('Release actions by state', () => {
  test('rolling out: Stop, Pause, Raise, and no primary', () => {
    expect(actionsFor(rolling, on)).toMatchObject({ row: ['stop', 'pause', 'raise'], primary: null })
  })

  test('rolling out with an open alert: Raise moves into the menu, and Pause is the primary', () => {
    expect(actionsFor(rolling, alert)).toEqual({
      row: ['stop', 'pause'],
      primary: 'pause',
      menu: ['raise', 'rollback', 'copy'],
    })
  })

  test('live at 100%: Stop only', () => {
    expect(actionsFor(live, on)).toMatchObject({ row: ['stop'], primary: null })
  })

  test('paused: Stop, Raise, Unpause; Unpause is the primary unless an alert is open', () => {
    expect(actionsFor(paused, on)).toMatchObject({ row: ['stop', 'raise', 'unpause'], primary: 'unpause' })
    expect(actionsFor(paused, alert)).toMatchObject({ row: ['stop', 'raise', 'unpause'], primary: null })
  })

  test('paused at 100%: no Raise, because there is nothing above it', () => {
    const full = { state: 'paused', rolloutPercent: 100 } as const
    expect(actionsFor(full, on)).toMatchObject({ row: ['stop', 'unpause'], primary: 'unpause' })
    expect(actionsFor(full, alert)).toMatchObject({ row: ['stop', 'unpause'], primary: null })
  })

  test('stopped: Re-enable only', () => {
    expect(actionsFor(stopped, on)).toMatchObject({ row: ['enable'], primary: null })
  })

  test('an arm of a running experiment has no Raise: its percent is the experiment’s', () => {
    expect(actionsFor(rolling, { ...on, arm: true })).toEqual({
      row: ['stop', 'pause'],
      primary: null,
      menu: ['rollback', 'copy'],
    })
    expect(actionsFor(rolling, { ...alert, arm: true })).toEqual({
      row: ['stop', 'pause'],
      primary: 'pause',
      menu: ['rollback', 'copy'],
    })
    expect(actionsFor(paused, { ...on, arm: true })).toMatchObject({ row: ['stop', 'unpause'], primary: 'unpause' })
    expect(actionsFor(rolling, { ...on, arm: false }).row).toEqual(['stop', 'pause', 'raise'])
  })

  test('the menu holds Roll back only when the channel has another enabled release, and always Copy', () => {
    expect(actionsFor(rolling, on).menu).toEqual(['rollback', 'copy'])
    expect(actionsFor(rolling, { alert: false, canRollBack: false }).menu).toEqual(['copy'])
  })
})

describe('the phone ActionBar', () => {
  test('the bar holds the primary, and the rest goes in the … menu', () => {
    expect(barFor(actionsFor(rolling, alert))).toEqual({
      button: 'pause',
      sheet: [],
      more: ['stop', 'raise', 'rollback', 'copy'],
    })
  })

  test('a state with no primary shows Actions…, whose sheet lists the row', () => {
    expect(barFor(actionsFor(rolling, on))).toEqual({
      button: 'actions',
      sheet: ['stop', 'pause', 'raise'],
      more: ['rollback', 'copy'],
    })
    expect(barFor(actionsFor(stopped, on)).button).toBe('actions')
    expect(barFor(actionsFor(paused, alert)).button).toBe('actions')
  })

  test('Stop release… is never the bar’s own button, in any state', () => {
    for (const state of [rolling, live, paused, stopped]) {
      for (const a of [on, alert]) expect(barFor(actionsFor(state, a)).button).not.toBe('stop')
    }
  })
})
