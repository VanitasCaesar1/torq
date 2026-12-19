import { describe, expect, mock, test } from 'bun:test'
import { createHealthGate } from '../src/launch'
import { fakeNative, makeState, FRAMEWORK_ID, type FakeNative } from './fakes'

// `updateRuntime` imports the native module, which needs the Nitro runtime. A stand-in loads instead.
await mock.module('../src/Torq.nitro', () => ({ Torq: {} }))
const { createNitroRuntime } = await import('../src/updateRuntime')

/** A native module whose `markHealthy` and `reportFailure` refuse, as native does, until the load is counted. */
function uncountedNative(): FakeNative & { counted: boolean; fire: (() => void) | null } {
  const base = fakeNative(makeState())
  const native = Object.assign(base, {
    counted: false,
    fire: null as (() => void) | null,
    markHealthy: (...args: unknown[]) => {
      base.calls.push({ name: 'markHealthy', args })
      return native.counted
    },
    reportFailure: (...args: unknown[]) => {
      base.calls.push({ name: 'reportFailure', args })
      return native.counted
    },
    onCounted: (callback: () => void) => {
      native.fire = callback
    },
  })
  return native as FakeNative & { counted: boolean; fire: (() => void) | null }
}

/** The runtime and the real health gate of an update `u1`, as the provider connects them. */
function withGate(native: FakeNative) {
  const runtime = createNitroRuntime(native as any)
  const scheduled: Array<() => void> = []
  const gate = createHealthGate({
    native,
    runningUpdateId: 'u1',
    frameworkId: FRAMEWORK_ID,
    framework: runtime.framework,
    reload: () => true,
    schedule: (callback) => scheduled.push(callback),
    errorFrames: false,
    bundleFile: null,
  })
  runtime.onCounted?.(() => gate.restart())
  let confirmed = false
  gate.whenHealthy(() => {
    confirmed = true
  })
  return { runtime, gate, scheduled, confirmed: () => confirmed }
}

const names = (native: FakeNative) => native.calls.map((call) => call.name)

describe('createNitroRuntime', () => {
  test('hands onCounted to the native module when it has one', () => {
    const native = uncountedNative()
    const { runtime } = withGate(native)
    expect(typeof runtime.onCounted).toBe('function')
    expect(native.fire).not.toBeNull()
  })

  test('has no onCounted when the native module has none', () => {
    const runtime = createNitroRuntime(fakeNative(makeState()) as any)
    expect(runtime.onCounted).toBeUndefined()
  })

  test('an uncounted load leaves the update unconfirmed until onCounted fires, then the next window confirms it', () => {
    const native = uncountedNative()
    const { gate, scheduled, confirmed } = withGate(native)
    gate.onCommit()
    scheduled[0]!()
    // Native refused: nothing is marked healthy in JavaScript either.
    expect(names(native)).toEqual(['markHealthy'])
    expect(confirmed()).toBe(false)
    native.counted = true
    native.fire!()
    expect(scheduled).toHaveLength(2)
    scheduled[1]!()
    expect(names(native)).toEqual(['markHealthy', 'markHealthy'])
    expect(confirmed()).toBe(true)
  })

  test('an error in an uncounted load fails nothing, and the counted window starts clean', () => {
    const native = uncountedNative()
    const { gate, scheduled, confirmed } = withGate(native)
    gate.onCommit()
    expect(gate.onError(new Error('boom'))).toBe(false)
    expect(names(native)).toEqual(['reportFailure', 'reportEvent'])
    // The refused error does not stop the window, but the gate is errored until the load is counted.
    scheduled[0]!()
    expect(confirmed()).toBe(false)
    native.counted = true
    native.fire!()
    scheduled[scheduled.length - 1]!()
    expect(confirmed()).toBe(true)
  })

  test('without onCounted in the native module, the first window confirms the update', () => {
    // A binary built before the launch rule: `markHealthy` returns nothing, which reads as saved.
    const native = fakeNative(makeState())
    const { gate, scheduled, confirmed } = withGate(native)
    gate.onCommit()
    scheduled[0]!()
    expect(names(native)).toEqual(['markHealthy'])
    expect(confirmed()).toBe(true)
  })
})
