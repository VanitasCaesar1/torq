// Generated from packages/torq-native-core/js/provider.tsx. Edit it there.
import { Component, useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { createHealthGate, type HealthGate, type LaunchOutcome } from './launch'
import { onCheckEnd, shouldWait, waitMs } from './launchWait'
import { setReportSink } from './report'
import type { TorqRuntime } from './runtime'
import type { TorqState } from './types'
import type { TorqCore } from './core'

export interface TorqProviderProps {
  children: ReactNode
  /** Milliseconds to hold the app at startup for an update, at most 10,000. 0 (the default) turns it off. */
  waitOnLaunch?: number
  /** Shown instead of the children while waiting. Default: nothing, which is a blank screen. */
  fallback?: ReactNode
  /**
   * Record where an update's errors were thrown, as bytecode offsets, and send them with the failure. Read from the
   * first render. Default true; false sends plain `js_error` reasons.
   */
  errorFrames?: boolean
}

class ErrorCatcher extends Component<{ children: ReactNode; onError: (error: unknown) => void }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown) {
    this.props.onError(error)
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

/**
 * Builds the `<TorqProvider>` of one core. The start, the update check and the wait belong to the JavaScript runtime, not
 * to a mounted provider, so their state lives in this closure: a provider that mounts again neither starts, checks nor
 * waits twice.
 */
export function createTorqProvider(
  runtime: TorqRuntime,
  core: Pick<TorqCore, 'updateStore'> & Partial<Pick<TorqCore, 'notifications'>>,
): ComponentType<TorqProviderProps> {
  let started = false
  let checked = false
  let committed = false
  let notificationsStarted = false
  let waitForMs = 0
  let gate: HealthGate | null = null

  /** Once per JavaScript runtime: error capture, the health window and the update check. */
  function start(errorFrames: boolean): HealthGate {
    gate = createHealthGate({
      native: runtime.native,
      runningUpdateId: globalThis.__torqUpdateId,
      frameworkId: runtime.frameworkId(),
      framework: runtime.framework,
      // The gate restarts at once: it knows the running update just failed. App code goes through `Torq.reload()`.
      reload: () => runtime.reloadNow(() => gate?.reloadNotStarted()),
      schedule: (callback, ms) => setTimeout(callback, ms),
      errorFrames,
      // The self-probe: this code is inside the update's bytecode, so its own first frame names the update's file.
      bundleFile: runtime.bundleFile(),
      // React Native can count a load late, which starts a new window.
      countsLate: runtime.onCounted !== undefined,
    })
    core.updateStore().setStarted(gate)
    runtime.setErrorFrames?.(errorFrames)
    // React Native: a load that began without a screen got one, so the window that counts starts now. A render error
    // that the boundary caught before that was refused or came late, so the screen is built again to meet it inside
    // the counted window. Usually the fatal handler has ended the app by then; this is for an app whose handler does
    // not.
    runtime.onCounted?.(() => {
      if (gate?.restart() === true && renderFailed) resetCatcher()
    })
    runtime.installErrorCapture((error) => gate?.onError(error))
    setReportSink((error) => gate?.onError(error))
    return gate
  }

  /** Whether this runtime start holds the app: Release, `waitOnLaunch` on, and a start that is not an update's first run. */
  function decideWait(waitOnLaunch: number | undefined): boolean {
    if (waitMs(waitOnLaunch) === 0) return false
    try {
      return shouldWait(JSON.parse(runtime.native.getState()) as TorqState, globalThis.__torqUpdateId)
    } catch {
      return false
    }
  }

  // The wait belongs to the runtime, not to a mounted provider, so a provider that mounts again neither waits twice nor
  // loses the end of the wait.
  let holding = false
  let renderFailed = false
  let catcherKey = 0
  const holdListeners = new Set<() => void>()

  function subscribeHold(listener: () => void): () => void {
    holdListeners.add(listener)
    return () => {
      holdListeners.delete(listener)
    }
  }

  function notify(): void {
    for (const listener of [...holdListeners]) listener()
  }

  function endHold(): void {
    holding = false
    notify()
  }

  /** Mounts the children again after a render error that was refused. */
  function resetCatcher(): void {
    renderFailed = false
    catcherKey++
    notify()
  }

  /**
   * A render error the boundary caught. The gate decides first. When it did not ask for a reload (healthy, the
   * embedded bundle, a refused failure), the runtime may hand the error on as a fatal one: without Torq an uncaught
   * render error ends the app, and the boundary must not turn that into a blank screen no crash reporter sees.
   */
  function onRenderError(error: unknown): void {
    renderFailed = true
    if (gate?.onError(error) !== true) runtime.handOnFatal?.(error)
  }

  /**
   * Ends the wait at the first of two events: the check ending, or the timer. Restarts when the check staged an update or
   * rolled back a running one before the timer; otherwise it shows the children. Returns what to call when the check ends.
   */
  function holdApp(ms: number): (outcome: LaunchOutcome) => void {
    let over = false
    const settle = (outcome: LaunchOutcome | null, timedOut: boolean) => {
      if (over) return
      over = true
      clearTimeout(timer)
      if (onCheckEnd(outcome, timedOut, globalThis.__torqUpdateId !== undefined) === 'render') return endHold()
      try {
        // The fallback stays up until the new runtime replaces this one. When no reload starts, this runtime goes on.
        if (runtime.reloadNow(endHold) === false) endHold()
      } catch {
        endHold()
      }
    }
    const timer = setTimeout(() => settle(null, true), ms)
    return (outcome) => settle(outcome, false)
  }

  /**
   * React Native: reports when another library replaced the resolver. It only reports; the health gate sends it. The
   * walk resolves up to thousands of assets, so it waits for the bundle to be healthy: the reason is held until then
   * anyway, and the first frames stay free.
   */
  function selfCheckAssets(started: HealthGate): void {
    started.whenHealthy(() => {
      try {
        const reason = runtime.assetSelfCheck?.() ?? null
        if (reason !== null) started.reportWhenHealthy(reason)
      } catch {
        // The check is optional.
      }
    })
  }

  /** Starts the health window at the children's first commit, once per runtime. */
  function HealthStart() {
    useEffect(() => {
      if (gate === null || committed) return
      committed = true
      gate.onCommit()
      selfCheckAssets(gate)
    }, [])
    return null
  }

  return function TorqProvider({
    children,
    waitOnLaunch,
    fallback,
    errorFrames = runtime.errorFrames,
  }: TorqProviderProps) {
    const release = runtime.isRelease()
    if (release && !started) {
      started = true
      // Before the startup check can change `pending`.
      holding = decideWait(waitOnLaunch)
      waitForMs = waitMs(waitOnLaunch)
      start(errorFrames)
    }

    const waiting = useSyncExternalStore(subscribeHold, () => holding)
    const key = useSyncExternalStore(subscribeHold, () => catcherKey)

    useEffect(() => {
      // Once per JavaScript runtime: the notification code listens for taps and registers an install that opted in. A
      // build with no store has nothing to start, and the call says so by doing nothing.
      if (!notificationsStarted && runtime.notifications !== undefined) {
        notificationsStarted = true
        try {
          core.notifications?.().start()
        } catch {
          // Notifications are optional: a failure here must not touch the update logic.
        }
      }
      // Once per JavaScript runtime, even if the provider mounts again.
      if (!release || gate === null || checked) return
      checked = true
      const endOfWait = holding ? holdApp(waitForMs) : undefined
      void core
        .updateStore()
        .checkOutcome()
        .then((outcome) => {
          endOfWait?.(outcome)
          return runtime.afterLaunchCheck?.()
        })
    }, [release])

    if (!release) return <>{children}</>
    return (
      <ErrorCatcher key={key} onError={onRenderError}>
        {waiting ? (
          (fallback ?? null)
        ) : (
          <>
            <HealthStart />
            {children}
          </>
        )}
      </ErrorCatcher>
    )
  }
}
