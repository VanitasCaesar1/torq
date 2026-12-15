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
      menu: ['raise', 'ramp-setup', 'rollback', 'copy'],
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
    expect(actionsFor(rolling, on).menu).toEqual(['ramp-setup', 'rollback', 'copy'])
    expect(actionsFor(rolling, { alert: false, canRollBack: false }).menu).toEqual(['ramp-setup', 'copy'])
  })
})

describe('Release actions with a ramp (guarded-rollouts.md, section 9)', () => {
  const active = { state: 'active' } as const
  const held = { state: 'held' } as const

  test('live or paused with no ramp: as today, and Set up ramp… in the menu', () => {
    expect(actionsFor(rolling, on)).toEqual({
      row: ['stop', 'pause', 'raise'],
      primary: null,
      menu: ['ramp-setup', 'rollback', 'copy'],
    })
    expect(actionsFor(paused, on)).toEqual({
      row: ['stop', 'raise', 'unpause'],
      primary: 'unpause',
      menu: ['ramp-setup', 'rollback', 'copy'],
    })
    expect(actionsFor(rolling, alert).menu).toEqual(['raise', 'ramp-setup', 'rollback', 'copy'])
  })

  test('there is nothing to ramp to at 100%, on a stopped release or on an arm', () => {
    expect(actionsFor(live, on).menu).toEqual(['rollback', 'copy'])
    expect(actionsFor({ state: 'paused', rolloutPercent: 100 }, on).menu).toEqual(['rollback', 'copy'])
    expect(actionsFor(stopped, on).menu).toEqual(['rollback', 'copy'])
    expect(actionsFor(rolling, { ...on, arm: true }).menu).toEqual(['rollback', 'copy'])
    expect(actionsFor(rolling, { ...on, arm: true, ramp: active }).row).toEqual(['stop', 'pause'])
  })

  test('live, ramp active: stop, pause, Edit ramp…, no primary; Raise and Cancel ramp… in the menu', () => {
    expect(actionsFor(rolling, { ...on, ramp: active })).toEqual({
      row: ['stop', 'pause', 'ramp-edit'],
      primary: null,
      menu: ['raise', 'ramp-cancel', 'rollback', 'copy'],
    })
  })

  test('live, ramp active, with an open alert: Pause stays the primary, last in the row', () => {
    expect(actionsFor(rolling, { ...alert, ramp: active })).toEqual({
      row: ['stop', 'ramp-edit', 'pause'],
      primary: 'pause',
      menu: ['raise', 'ramp-cancel', 'rollback', 'copy'],
    })
  })

  test('paused, ramp active: stop, raise, unpause; Edit ramp… and Cancel ramp… in the menu', () => {
    expect(actionsFor(paused, { ...on, ramp: active })).toEqual({
      row: ['stop', 'raise', 'unpause'],
      primary: 'unpause',
      menu: ['ramp-edit', 'ramp-cancel', 'rollback', 'copy'],
    })
    expect(actionsFor(paused, { ...alert, ramp: active }).primary).toBeNull()
  })

  test('paused, ramp held: stop and Resume ramp…, no primary; Unpause and Cancel ramp… in the menu', () => {
    for (const options of [on, alert]) {
      expect(actionsFor(paused, { ...options, ramp: held })).toEqual({
        row: ['stop', 'ramp-resume'],
        primary: null,
        menu: ['unpause', 'ramp-cancel', 'rollback', 'copy'],
      })
    }
  })

  test('a held ramp has no primary on a phone: the bar says Actions… and its sheet lists the row', () => {
    expect(barFor(actionsFor(paused, { ...alert, ramp: held }))).toEqual({
      button: 'actions',
      sheet: ['stop', 'ramp-resume'],
      more: ['unpause', 'ramp-cancel', 'rollback', 'copy'],
    })
  })
})

describe('the phone ActionBar', () => {
  test('the bar holds the primary, and the rest goes in the … menu', () => {
    expect(barFor(actionsFor(rolling, alert))).toEqual({
      button: 'pause',
      sheet: [],
      more: ['stop', 'raise', 'ramp-setup', 'rollback', 'copy'],
    })
  })

  test('a state with no primary shows Actions…, whose sheet lists the row', () => {
    expect(barFor(actionsFor(rolling, on))).toEqual({
      button: 'actions',
      sheet: ['stop', 'pause', 'raise'],
      more: ['ramp-setup', 'rollback', 'copy'],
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
