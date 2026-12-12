// Generated from packages/torq-native-core/js/errors.ts. Edit it there.
export type ErrorSink = (error: unknown) => void

type Callback = (...args: any[]) => void

function guard(callback: Callback, onError: ErrorSink): Callback {
  return (...args) => {
    try {
      callback(...args)
    } catch (error) {
      onError(error)
      throw error
    }
  }
}

/**
 * Reports errors thrown by timer, animation frame and microtask callbacks, and
 * unhandled promise rejections, then lets them continue as before. It does not
 * touch `console.error`: errors that the app or NitroUI already handled and
 * logged do not count. Follows `nitro-ui-harness/src/uncaught.ts`.
 */
export function installErrorCapture(onError: ErrorSink, target: Record<string, any> = globalThis): void {
  for (const name of ['setTimeout', 'setInterval'] as const) {
    const original = target[name]
    if (typeof original !== 'function') continue
    target[name] = (callback: Callback, ms?: number, ...rest: unknown[]) =>
      original(guard(callback, onError), ms, ...rest)
  }
  for (const name of ['requestAnimationFrame', 'queueMicrotask'] as const) {
    const original = target[name]
    if (typeof original !== 'function') continue
    target[name] = (callback: Callback) => original(guard(callback, onError))
  }
  const hermes = target.HermesInternal
  const enableTracker: unknown = hermes?.enablePromiseRejectionTracker
  if (typeof enableTracker === 'function') {
    enableTracker.call(hermes, {
      allRejections: true,
      onUnhandled: (_id: number, rejection: unknown) => onError(rejection),
    })
  }
}
