import { useEffect, useRef, useState, type ReactNode } from 'react'
import { motion } from '@/motion.generated'
import { cn } from '@/lib/utils'

/**
 * Loading to loaded without layout shift (docs/designs/dashboard.md, Motion → Skeleton to content).
 *  - A region is a grid with one cell. The skeleton and the content both sit in it (`grid-area: 1 / 1`). The skeleton
 *    is `aria-hidden`, and the region has `aria-busy` until the swap.
 *  - Under the skeleton delay (200 ms) no skeleton shows: content that arrives in time appears at once, with no fade.
 *    Cached content (`ready` from the first render) always appears at once.
 *  - When the data arrives after the skeleton showed, the content mounts at opacity 0 and the two layers cross-fade
 *    over --dur-base with --ease-fade: only opacity changes. Then the skeleton is removed.
 *  - Top down: a region below another passes `above` (is the region above it swapped?). Until then it only reserves
 *    its space, so painted content is never pushed.
 *  - There is no minimum time on screen for a skeleton, and no stagger.
 */
export function Region({
  ready,
  above = true,
  skeleton,
  children,
  className,
  ...props
}: {
  ready: boolean
  above?: boolean
  skeleton: ReactNode
  children: ReactNode
  className?: string
  'data-stable'?: string
}) {
  const [skeletonShown, setSkeletonShown] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const swap = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(swap.current), [])

  // The delay starts once the region above has swapped.
  useEffect(() => {
    if (ready || !above) return
    const timer = window.setTimeout(() => setSkeletonShown(true), motion.skeletonDelay)
    return () => window.clearTimeout(timer)
  }, [ready, above])

  // The swap: both layers for --dur-base, then the skeleton goes.
  useEffect(() => {
    if (!ready || !skeletonShown || leaving) return
    setLeaving(true)
    swap.current = window.setTimeout(() => {
      setLeaving(false)
      setSkeletonShown(false)
    }, motion.durBase)
  }, [ready, skeletonShown, leaving])

  const showContent = ready && (!skeletonShown || leaving)
  return (
    <div
      data-slot="region"
      aria-busy={!ready || leaving || undefined}
      className={cn('grid grid-cols-[minmax(0,1fr)]', className)}
      {...props}
    >
      {skeletonShown ? (
        <div aria-hidden="true" className={cn('[grid-area:1/1] min-w-0', leaving && 'motion-crossfade-out')}>
          {skeleton}
        </div>
      ) : null}
      {showContent ? (
        <div className={cn('[grid-area:1/1] min-w-0', leaving && 'motion-crossfade-in')}>{children}</div>
      ) : null}
    </div>
  )
}

/** [a, b, c] becomes [a, a && b, a && b && c]: a region reveals only after every region above it has. */
export function revealOrder(ready: boolean[]): boolean[] {
  return ready.map((_, index) => ready.slice(0, index + 1).every(Boolean))
}
