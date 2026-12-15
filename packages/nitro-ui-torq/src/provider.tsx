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
  core: Pick<TorqCore, 'updateStore'>,
): ComponentType<TorqProviderProps> {
  let started = false
  let checked = false
  let committed = false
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
      reload: () => runtime.reloadNow(),
      schedule: (callback, ms) => setTimeout(callback, ms),
      errorFrames,
      // The self-probe: this code is inside the update's bytecode, so its own first frame names the update's file.
      bundleFile: runtime.bundleFile(),
    })
    core.updateStore().setStarted(gate)
    // React Native: a load that began without a screen got one, so the window that counts starts now.
    runtime.onCounted?.(() => gate?.restart())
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
  const holdListeners = new Set<() => void>()

  function subscribeHold(listener: () => void): () => void {
    holdListeners.add(listener)
    return () => {
      holdListeners.delete(listener)
    }
  }

  function endHold(): void {
    holding = false
    for (const listener of [...holdListeners]) listener()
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
        // The fallback stays up until the new runtime replaces this one.
        runtime.reloadNow()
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

    useEffect(() => {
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
      <ErrorCatcher onError={(error) => gate?.onError(error)}>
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
