import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createTorqCore } from '../src/core/core'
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

  test('a rollback waits for beforeReload, reloads once, and keeps later errors from the previous handler', async () => {
    const fx = fixture({ failureAccepted: true })
    let settle = () => {}
    let asked = 0
    fx.deps.beforeReload = () => {
      asked++
      return new Promise<void>((resolve) => (settle = resolve))
    }
    const { runtime } = withGate(fx)
    fx.handler()(new Error('boom'))
    expect(asked).toBe(1)
    expect(names(fx.native)).toEqual(['reportFailure'])
    // The failing bundle goes on throwing while it waits: nothing reaches React Native's handler or reloads again.
    fx.handler()(new Error('again'), true)
    runtime.reloadNow()
    expect(asked).toBe(1)
    expect(fx.previous).toHaveLength(0)
    settle()
    await Promise.resolve()
    await Promise.resolve()
    expect(names(fx.native)).toEqual(['reportFailure', 'reload'])
  })

  test('a reload goes ahead when beforeReload rejects, throws, or never settles', async () => {
    const rejects = fixture({ failureAccepted: true })
    rejects.deps.beforeReload = () => Promise.reject(new Error('offline'))
    withGate(rejects)
    rejects.handler()(new Error('boom'))
    await Promise.resolve()
    await Promise.resolve()
    expect(names(rejects.native)).toEqual(['reportFailure', 'reload'])

    const throws = fixture({ failureAccepted: true })
    throws.deps.beforeReload = () => {
      throw new Error('no fetch')
    }
    withGate(throws)
    throws.handler()(new Error('boom'))
    expect(names(throws.native)).toEqual(['reportFailure', 'reload'])

    const hangs = fixture({ failureAccepted: true })
    hangs.deps.beforeReload = () => new Promise(() => {})
    hangs.deps.beforeReloadMs = 5
    withGate(hangs)
    hangs.handler()(new Error('boom'))
    expect(names(hangs.native)).toEqual(['reportFailure'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(names(hangs.native)).toEqual(['reportFailure', 'reload'])
  })

  test('a reload that throws lets errors reach the previous handler again, and can be asked for again', () => {
    const fx = fixture()
    let fail = true
    fx.native.reload = () => {
      fx.native.calls.push({ name: 'reload', args: [] })
      if (fail) throw new Error('no host')
    }
    const runtime = createRuntime(fx.deps)
    expect(() => runtime.reloadNow()).toThrow('no host')
    fx.handler()(new Error('boom'))
    expect(fx.previous).toHaveLength(1)
    fail = false
    runtime.reloadNow()
    expect(names(fx.native).filter((name) => name === 'reload')).toHaveLength(2)
  })

  test('a reload that did not start leaves the runtime working and can be asked for again', () => {
    const fx = fixture()
    let starts = false
    fx.native.reload = () => {
      fx.native.calls.push({ name: 'reload', args: [] })
      return starts
    }
    const { runtime } = withGate(fx)
    expect(runtime.reloadNow()).toBe(false)
    // Later errors reach the gate and the previous handler again.
    fx.handler()(new Error('boom'), true)
    expect(fx.previous).toHaveLength(1)
    // The gate saw it and asked for its rollback reload, which did not start either.
    expect(names(fx.native)).toEqual(['reload', 'reportFailure', 'reload'])
    starts = true
    expect(runtime.reloadNow()).toBe(true)
    expect(names(fx.native).filter((name) => name === 'reload')).toHaveLength(3)
  })

  test('Torq.reload reports a reload that did not start and tries again on the next call', () => {
    const fx = fixture()
    let starts = false
    fx.native.reload = () => {
      fx.native.calls.push({ name: 'reload', args: [] })
      return starts
    }
    const core = createTorqCore(createRuntime(fx.deps))
    expect(core.reload()).toBe(false)
    expect(core.reload()).toBe(false)
    starts = true
    expect(core.reload()).toBe(true)
    // Started: a second call is a no-op.
    expect(core.reload()).toBe(true)
    expect(names(fx.native).filter((name) => name === 'reload')).toHaveLength(3)
  })

  test('a reload that waits for beforeReload and then does not start clears the schedule', async () => {
    const fx = fixture()
    let starts = false
    fx.native.reload = () => {
      fx.native.calls.push({ name: 'reload', args: [] })
      return starts
    }
    fx.deps.beforeReload = () => Promise.resolve()
    const core = createTorqCore(createRuntime(fx.deps))
    expect(core.reload()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(names(fx.native)).toEqual(['reload'])
    fx.handler()(new Error('boom'), true)
    expect(fx.previous).toHaveLength(1)
    starts = true
    core.reload()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(names(fx.native).filter((name) => name === 'reload')).toHaveLength(2)
  })

  test('a native reload that returns nothing (an older binary) counts as started', () => {
    const fx = fixture()
    const runtime = createRuntime(fx.deps)
    expect(runtime.reloadNow()).toBe(true)
    fx.handler()(new Error('boom'), true)
    expect(fx.previous).toHaveLength(0)
    expect(runtime.reloadNow()).toBe(true)
    expect(names(fx.native).filter((name) => name === 'reload')).toHaveLength(1)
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

  describe('with frames in the stack', () => {
    const framed = () =>
      Object.assign(new Error('boom'), { stack: 'Error: boom\n    at a (address at main.hbc:1:3217)' })
    /** `bundleFile()` reads `new Error().stack` once; give it a bytecode frame in `main.hbc`. */
    const withBundleFile = (run: () => void) => {
      const before = Error.prepareStackTrace
      Error.prepareStackTrace = () => 'Error\n    at probe (address at main.hbc:1:1)'
      try {
        run()
      } finally {
        Error.prepareStackTrace = before
      }
    }

    test('a rejection carries its frames by default', () => {
      const fx = fixture()
      createRuntime(fx.deps)
      const rejection = framed()
      withBundleFile(() => fx.unhandled()(1, rejection))
      expect(events(fx.native)).toEqual([{ event: 'js_error', reason: 'js_error@3217' }])
    })

    test('setErrorFrames(false) sends plain reasons for a rejection and an error the runtime reports', () => {
      const fx = fixture()
      const runtime = createRuntime(fx.deps)
      runtime.setErrorFrames?.(false)
      const rejection = framed()
      // Both inside withBundleFile, so each would carry frames if frames were on.
      withBundleFile(() => {
        fx.unhandled()(1, rejection)
        fx.handler()(framed(), true)
      })
      expect(events(fx.native)).toEqual([{ event: 'js_error' }, { event: 'js_error' }])
    })
  })

  test('handOnFatal runs the whole chain, so a reporter installed after Torq sees the error once, as fatal', () => {
    const fx = fixture()
    const fatal: boolean[] = []
    let current: Handler = (_error, isFatal) => {
      fatal.push(isFatal === true)
    }
    fx.deps.errorUtils = {
      getGlobalHandler: () => current,
      setGlobalHandler: (handler) => {
        current = handler
      },
    }
    const runtime = createRuntime(fx.deps)
    const seen: boolean[] = []
    const torqs = current
    // A reporter installed after Torq: it wraps Torq's handler.
    current = (error, isFatal) => {
      seen.push(isFatal === true)
      torqs(error, isFatal)
    }
    runtime.handOnFatal?.(new Error('render'))
    expect(seen).toEqual([true])
    expect(fatal).toEqual([true])
    // The gate counted it already: nothing is reported or failed again.
    expect(names(fx.native)).not.toContain('reportEvent')
    expect(names(fx.native)).not.toContain('reportFailure')
    // The next error is an ordinary one again.
    current(new Error('later'), true)
    expect(events(fx.native)).toEqual([{ event: 'js_error' }])
  })

  test('handOnFatal counts the error once when a reporter calls on to Torq after an await', async () => {
    const fx = fixture()
    const base: unknown[] = []
    let current: Handler = (error) => {
      base.push(error)
    }
    fx.deps.errorUtils = {
      getGlobalHandler: () => current,
      setGlobalHandler: (handler) => {
        current = handler
      },
    }
    const runtime = createRuntime(fx.deps)
    const torqs = current
    // A reporter installed after Torq that flushes first, then calls the handler it wrapped.
    let done: Promise<void> = Promise.resolve()
    current = (error, isFatal) => {
      done = Promise.resolve().then(() => torqs(error, isFatal))
    }
    runtime.handOnFatal?.(new Error('render'))
    await done
    expect(names(fx.native)).not.toContain('reportEvent')
    expect(names(fx.native)).not.toContain('reportFailure')
    expect(base).toHaveLength(1)
  })

  test('handOnFatal does nothing while the runtime is being replaced, or outside a release', () => {
    const fx = fixture()
    const runtime = createRuntime(fx.deps)
    runtime.reloadNow()
    runtime.handOnFatal?.(new Error('render'))
    expect(fx.previous).toHaveLength(0)

    const dev = fixture({ dev: true })
    createRuntime(dev.deps).handOnFatal?.(new Error('render'))
    expect(dev.previous).toHaveLength(0)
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
