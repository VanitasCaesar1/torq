import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHealthGate } from '../src/core/launch'
import { createRuntime, type RuntimeDeps, type RuntimeNative } from '../src/runtime'
import { fakeNative, FRAMEWORK_ID, makeState, type FakeNative } from '../../torq-native-core/js/fakes'

type Handler = (error: unknown, isFatal?: boolean) => void

interface Fixture {
  native: FakeNative & RuntimeNative & { counted: (() => void) | null }
  deps: RuntimeDeps
  previous: Array<unknown>
  /** What the app's code sets: the handler Torq installed. */
  handler(): Handler
  /** The tracker's `onUnhandled`. */
  unhandled(): (id: number, rejection: unknown) => void
  installs: { handler: number; tracker: number }
}

const BINARY = JSON.stringify({ v: 1, framework: 'react-native', frameworkId: FRAMEWORK_ID })

function fixture(options: { binary?: string; dev?: boolean; failureAccepted?: boolean } = {}): Fixture {
  const base = fakeNative(makeState())
  const native = Object.assign(base, {
    counted: null as (() => void) | null,
    getBinary: () => options.binary ?? BINARY,
    reload: () => {
      base.calls.push({ name: 'reload', args: [] })
    },
    onCounted: (callback: () => void) => {
      native.counted = callback
    },
  }) as Fixture['native']
  native.reportFailure = (...args: unknown[]) => {
    base.calls.push({ name: 'reportFailure', args })
    return options.failureAccepted ?? true
  }
  const previous: unknown[] = []
  let installed: Handler | null = null
  let tracker: { onUnhandled?: (id: number, rejection: unknown) => void } | null = null
  const installs = { handler: 0, tracker: 0 }
  const deps: RuntimeDeps = {
    native,
    dev: options.dev ?? false,
    errorUtils: {
      getGlobalHandler: () => (error) => {
        previous.push(error)
      },
      setGlobalHandler: (handler) => {
        installs.handler++
        installed = handler
      },
    },
    hermes: {
      enablePromiseRejectionTracker: (config) => {
        installs.tracker++
        tracker = config
      },
    },
  }
  return {
    native,
    deps,
    previous,
    installs,
    handler: () => installed as Handler,
    unhandled: () => tracker!.onUnhandled as (id: number, rejection: unknown) => void,
  }
}

const events = (native: FakeNative) =>
  native.calls.filter((call) => call.name === 'reportEvent').map((call) => JSON.parse(call.args[0] as string))
const names = (native: FakeNative) => native.calls.map((call) => call.name)

/** A runtime running update `u1`, with the real health gate as the error sink, as the provider connects it. */
function withGate(fx: Fixture) {
  const runtime = createRuntime(fx.deps)
  const scheduled: Array<() => void> = []
  const gate = createHealthGate({
    native: fx.native,
    runningUpdateId: 'u1',
    frameworkId: runtime.frameworkId(),
    framework: runtime.framework,
    reload: () => runtime.reloadNow(),
    schedule: (callback) => scheduled.push(callback),
    errorFrames: true,
    bundleFile: null,
  })
  runtime.onCounted?.(() => gate.restart())
  runtime.installErrorCapture((error) => gate.onError(error))
  return { runtime, gate, scheduled }
}

beforeEach(() => {
  globalThis.__torqUpdateId = 'u1'
})
afterEach(() => {
  delete globalThis.__torqUpdateId
  delete globalThis.__torqClient
})

describe('createRuntime', () => {
  test('release detection: dev, or an empty binary, is not a release', () => {
    expect(createRuntime(fixture().deps).isRelease()).toBe(true)
    expect(createRuntime(fixture({ dev: true }).deps).isRelease()).toBe(false)
    expect(createRuntime(fixture({ binary: '' }).deps).isRelease()).toBe(false)
  })

  test('the framework is react-native and the framework id is the resource', () => {
    const runtime = createRuntime(fixture().deps)
    expect(runtime.framework).toBe('react-native')
    expect(runtime.frameworkId()).toBe(FRAMEWORK_ID)
    expect(createRuntime(fixture({ binary: '' }).deps).frameworkId()).toBe('')
    expect(runtime.errorFrames).toBe(true)
    expect(runtime.launchOptions().hasHybridClass('x')).toBe(true)
    expect(runtime.launchOptions().hasImage('x')).toBe(true)
  })

  test('the client marker, the handler and the tracker are installed once, when it is created', () => {
    const fx = fixture()
    createRuntime(fx.deps)
    expect(globalThis.__torqClient).toBe('react-native-torq')
    expect(fx.installs).toEqual({ handler: 1, tracker: 1 })
    expect(fx.native.counted).not.toBeNull()
  })

  test('an error in an uncounted load is reported as one js_error event and fails nothing', () => {
    const fx = fixture({ failureAccepted: false })
    const { runtime } = withGate(fx)
    fx.handler()(new Error('boom'), true)
    expect(events(fx.native)).toEqual([{ event: 'js_error' }])
    expect(names(fx.native)).not.toContain('reload')
    expect(runtime.isRelease()).toBe(true)
    // React Native's own handler still ran: nothing was rolled back.
    expect(fx.previous).toHaveLength(1)
  })

  test('a headless launch, with no health gate yet, reports the error as an event', () => {
    const fx = fixture()
    createRuntime(fx.deps)
    fx.handler()(new Error('boom'), false)
    expect(events(fx.native)).toEqual([{ event: 'js_error' }])
    expect(names(fx.native)).not.toContain('reportFailure')
    expect(fx.previous).toHaveLength(1)
  })

  test('a reload is asked for only when reportFailure returned true', () => {
    const refused = fixture({ failureAccepted: false })
    withGate(refused)
    refused.handler()(new Error('boom'))
    expect(names(refused.native)).toEqual(['reportFailure', 'reportEvent'])

    const accepted = fixture({ failureAccepted: true })
    withGate(accepted)
    accepted.handler()(new Error('boom'))
    expect(names(accepted.native)).toEqual(['reportFailure', 'reload'])
  })

  test('during a rollback the previous handler is skipped, otherwise it is called', () => {
    const rolledBack = fixture({ failureAccepted: true })
    withGate(rolledBack)
    rolledBack.handler()(new Error('boom'))
    expect(rolledBack.previous).toHaveLength(0)

    const kept = fixture({ failureAccepted: false })
    withGate(kept)
    kept.handler()(new Error('boom'))
    expect(kept.previous).toHaveLength(1)
  })

  test('the window starts at the first commit and again after onCounted', () => {
    const fx = fixture()
    const { gate, scheduled } = withGate(fx)
    // Counted before the first commit: nothing to restart.
    fx.native.counted!()
    expect(scheduled).toHaveLength(0)
    gate.onCommit()
    expect(scheduled).toHaveLength(1)
    fx.native.counted!()
    expect(scheduled).toHaveLength(2)
    // Only the newest window acts.
    scheduled[0]!()
    expect(names(fx.native)).not.toContain('markHealthy')
    scheduled[1]!()
    expect(names(fx.native)).toEqual(['markHealthy'])
  })

  test('a rejection is reported as one js_error event and fails nothing', () => {
    const fx = fixture()
    withGate(fx)
    fx.unhandled()(1, new Error('offline'))
    expect(events(fx.native)).toEqual([{ event: 'js_error' }])
    expect(names(fx.native)).toEqual(['reportEvent'])
  })

  test('outside a release the handler passes through and no tracker is set', () => {
    const fx = fixture({ dev: true })
    createRuntime(fx.deps)
    expect(fx.installs.tracker).toBe(0)
    fx.handler()(new Error('boom'))
    expect(fx.native.calls).toEqual([])
    expect(fx.previous).toHaveLength(1)
  })
})
