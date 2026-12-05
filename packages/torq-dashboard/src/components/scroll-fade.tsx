import { useEffect, useState, type RefObject } from 'react'
import { cn } from '@/lib/utils'

/**
 * The bottom edge of a scrolling pane fades while there is more below it, so a pane cut at the fold says that it goes
 * on (dashboard.md, the split Panel). It is the scroller's last child, sticky at its bottom, and takes no room: its
 * negative margin lays it over the content's own bottom padding. It watches the pane's size, its children's sizes (an
 * image that loads) and the scroll position.
 */
export function ScrollFade({ pane }: { pane: RefObject<HTMLElement | null> }) {
  const [more, setMore] = useState(false)

  useEffect(() => {
    const el = pane.current
    if (!el) return
    const check = () => setMore(el.scrollHeight - el.scrollTop - el.clientHeight > 1)
    const sizes = new ResizeObserver(check)
    const watch = () => {
      sizes.disconnect()
      sizes.observe(el)
      for (const child of el.children) sizes.observe(child)
      check()
    }
    const children = new MutationObserver(watch)
    children.observe(el, { childList: true })
    el.addEventListener('scroll', check, { passive: true })
    watch()
    return () => {
      sizes.disconnect()
      children.disconnect()
      el.removeEventListener('scroll', check)
    }
  }, [pane])

  return (
    <div
      aria-hidden="true"
      data-slot="scroll-fade"
      data-more={more || undefined}
      className={cn(
        'pointer-events-none sticky bottom-0 -mt-8 h-8 bg-linear-to-t from-card to-transparent opacity-0',
        'transition-opacity duration-(--dur-base) ease-(--ease-fade) data-more:opacity-100 motion-reduce:transition-none',
      )}
    />
  )
}
