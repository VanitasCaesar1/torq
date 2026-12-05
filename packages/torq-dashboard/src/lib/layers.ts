import { useEffect, useRef, useState } from 'react'
import { motion } from '@/motion.generated'

/**
 * What a Settings section opens: one dialog or sheet (a "layer") at a time, and where focus goes back to when it has
 * left. The layer is kept for as long as its exit takes, so what it showed (a token, an invite link) goes with it.
 */
export function useLayers<What extends object>() {
  const [layer, setLayer] = useState<(What & { id: number }) | null>(null)
  const [open, setOpen] = useState(false)
  const count = useRef(0)
  const opener = useRef<HTMLElement | null>(null)
  const fallback = useRef<string | null>(null)
  const timers = useRef<number[]>([])
  useEffect(() => () => timers.current.forEach((timer) => window.clearTimeout(timer)), [])

  const show = (next: What, from: HTMLElement | null, instead: string | null = null) => {
    timers.current.forEach((timer) => window.clearTimeout(timer))
    timers.current = []
    opener.current = from
    fallback.current = instead
    count.current += 1
    setLayer({ ...next, id: count.current })
    setOpen(true)
  }
  /** The layer leaves, and is dropped once it has: a token it showed goes with it. */
  const close = () => {
    setOpen(false)
    timers.current.push(window.setTimeout(() => setLayer(null), motion.durSlowExit + 60))
  }
  const done = (after: () => void) => {
    close()
    timers.current.push(window.setTimeout(after, motion.durSlowExit))
  }
  /**
   * Focus goes back to the control that opened the layer. If that control is gone (an empty state's button once there is a
   * row), it goes to `instead`, else to the page's heading.
   */
  const restoreFocus = (event: Event) => {
    event.preventDefault()
    const from = opener.current
    const next = from?.isConnected
      ? from
      : fallback.current
        ? document.querySelector<HTMLElement>(fallback.current)
        : null
    ;(next ?? document.getElementById('page-title'))?.focus({ preventScroll: true })
  }
  return { layer, open, show, close, done, restoreFocus }
}
