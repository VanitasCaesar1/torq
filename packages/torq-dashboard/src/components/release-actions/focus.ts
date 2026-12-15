/** The sticky top bar's height. Anything under it is out of sight. */
export const TOP_BAR = 48

/**
 * The control that opened a layer, by its `data-action`: the one the member can see, if it still exists. The page has
 * the header's button and, once the header has scrolled away, the bar's: the one in the viewport wins.
 */
function opener(from: string): HTMLElement | null {
  const shown = [...document.querySelectorAll<HTMLElement>(`[data-action="${from}"]`)].filter(
    (el) => el.getClientRects().length > 0,
  )
  const inView = (el: HTMLElement) => {
    const box = el.getBoundingClientRect()
    return box.bottom > TOP_BAR && box.top < window.innerHeight
  }
  return shown.find(inView) ?? shown[0] ?? null
}

/**
 * After a layer closes, focus goes back to the control that opened it. If that control no longer exists (Pause on a
 * release that is now paused), it goes to the page's heading.
 */
export function restoreFocus(from: string): void {
  const target = opener(from)
  if (target) target.focus({ preventScroll: true })
  else document.getElementById('page-title')?.focus({ preventScroll: true })
}
