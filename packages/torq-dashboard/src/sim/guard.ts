// A button that changes what it does under the finger: the second press of a double press must not do the new thing.
import { useLayoutEffect, useRef } from 'react'

export const GUARD_MS = 600

/** Whether a press counts: not at once after `meaning` changed. */
export function useGuard(meaning: unknown): () => boolean {
  const last = useRef(meaning)
  const since = useRef(-Infinity)
  useLayoutEffect(() => {
    if (Object.is(last.current, meaning)) return
    last.current = meaning
    since.current = performance.now()
  }, [meaning])
  return () => performance.now() - since.current >= GUARD_MS
}
