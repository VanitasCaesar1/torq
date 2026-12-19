import { describe, expect, test } from 'bun:test'
import type { LaunchOutcome } from './launch'
import { MAX_WAIT_MS, isFirstRun, onCheckEnd, shouldWait, waitMs } from './launchWait'

const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ref = (id: string) => ({ id, frameworkId: 'a'.repeat(64) })
const current = (id: string, confirmed: boolean) => ({ ...ref(id), confirmed, attempts: 0 })

describe('waitMs', () => {
  test('turns the wait off for a value that is not finite or is 0 or less', () => {
    for (const value of [NaN, Infinity, -Infinity, -1, 0, -0, undefined, null, '3000', {}]) {
      expect(waitMs(value)).toBe(0)
    }
  })

  test('keeps a value up to 10,000 and caps the rest', () => {
    expect(waitMs(1)).toBe(1)
    expect(waitMs(3000)).toBe(3000)
    expect(waitMs(10_000)).toBe(10_000)
    expect(waitMs(10_001)).toBe(MAX_WAIT_MS)
    expect(waitMs(20_000)).toBe(MAX_WAIT_MS)
  })
})

describe('isFirstRun', () => {
  test('is true for the running update while its current is not confirmed', () => {
    expect(isFirstRun({ current: current(ID_A, false) }, ID_A)).toBe(true)
  })

  test('is false for a confirmed update, the embedded bundle, and a current that is not the running bundle', () => {
    expect(isFirstRun({ current: current(ID_A, true) }, ID_A)).toBe(false)
    expect(isFirstRun({ current: null }, undefined)).toBe(false)
    expect(isFirstRun({ current: current(ID_A, false) }, undefined)).toBe(false)
    expect(isFirstRun({ current: current(ID_A, false) }, ID_B)).toBe(false)
    expect(isFirstRun({ current: null }, ID_A)).toBe(false)
  })
})

describe('shouldWait', () => {
  test('waits on a cold launch of the embedded bundle', () => {
    expect(shouldWait({ current: null, pending: null }, undefined)).toBe(true)
  })

  test('waits on an update that has run before', () => {
    expect(shouldWait({ current: current(ID_A, true), pending: null }, ID_A)).toBe(true)
  })

  test('does not wait on an update that is on its first run, including the one the wait restarted into', () => {
    expect(shouldWait({ current: current(ID_A, false), pending: null }, ID_A)).toBe(false)
  })

  test('waits on a cold launch whose current is unconfirmed but is not the running bundle', () => {
    // The embedded bundle runs while native still lists an unconfirmed update as current (nothing was promoted).
    expect(shouldWait({ current: current(ID_A, false), pending: null }, undefined)).toBe(true)
    expect(shouldWait({ current: current(ID_A, false), pending: null }, ID_B)).toBe(true)
  })

  test('does not wait when pending is set at startup, because beginLaunch() did not run', () => {
    expect(shouldWait({ current: null, pending: ref(ID_B) }, undefined)).toBe(false)
    expect(shouldWait({ current: current(ID_A, true), pending: ref(ID_B) }, ID_A)).toBe(false)
  })

  test('waits on the runtime after a js_error rollback, which runs the previous confirmed bundle', () => {
    expect(shouldWait({ current: current(ID_A, true), pending: null }, ID_A)).toBe(true)
  })

  test('waits on the embedded bundle after a server rollback', () => {
    expect(shouldWait({ current: null, pending: null }, undefined)).toBe(true)
  })
})

describe('onCheckEnd', () => {
  const answered = { currentLabel: null, currentUpdateId: null }
  const outcomes: Record<string, LaunchOutcome> = {
    none: { kind: 'none', ...answered },
    sameAsRunning: { kind: 'sameAsRunning', ...answered },
    staged: {
      kind: 'staged',
      manifest: {
        id: ID_B,
        frameworkId: 'a'.repeat(64),
        createdAt: '',
        framework: 'nitro-ui',
        critical: false,
        requires: { classes: [], images: [] },
      },
      label: null,
      ...answered,
    },
    rolledBack: { kind: 'rolledBack', ...answered },
    network: { kind: 'network' },
    failed: { kind: 'failed', detail: 'hash' },
  }

  test('restarts before the timer when the check staged an update, whatever is running', () => {
    expect(onCheckEnd(outcomes.staged!, false, false)).toBe('reload')
    expect(onCheckEnd(outcomes.staged!, false, true)).toBe('reload')
  })

  test('restarts before the timer for a rollback only when an update is running', () => {
    expect(onCheckEnd(outcomes.rolledBack!, false, true)).toBe('reload')
    expect(onCheckEnd(outcomes.rolledBack!, false, false)).toBe('render')
  })

  test('renders the children for every other outcome', () => {
    for (const name of ['none', 'sameAsRunning', 'network', 'failed']) {
      expect(onCheckEnd(outcomes[name]!, false, false)).toBe('render')
      expect(onCheckEnd(outcomes[name]!, false, true)).toBe('render')
    }
  })

  test('renders the children once the timer has fired, whatever the outcome', () => {
    for (const outcome of Object.values(outcomes)) {
      expect(onCheckEnd(outcome, true, false)).toBe('render')
      expect(onCheckEnd(outcome, true, true)).toBe('render')
    }
    expect(onCheckEnd(null, true, true)).toBe('render')
  })

  test('renders the children when the timer fired and the check has not ended', () => {
    expect(onCheckEnd(null, false, true)).toBe('render')
  })
})
