import { useEffect } from 'react'

/** What `keyboardInset` reads: the layout viewport's height and the visual viewport (`window.visualViewport`). */
export interface ViewportSize {
  layoutHeight: number
  height: number
  offsetTop: number
  scale: number
}

/**
 * How many pixels of the layout viewport's bottom edge the on-screen keyboard covers. A `position: fixed` box with
 * `bottom: 0` stays under the keyboard on iOS, because the keyboard shrinks the visual viewport and leaves the layout
 * viewport as it was. A pinch zoom shrinks the visual viewport too, but it is not a keyboard, so it counts as 0.
 */
export function keyboardInset({ layoutHeight, height, offsetTop, scale }: ViewportSize): number {
  if (Math.abs(scale - 1) > 0.01) return 0
  const covered = layoutHeight - height - offsetTop
  return covered > 1 ? Math.round(covered) : 0
}

/**
 * While `active`, follows `visualViewport` and writes two custom properties on the root: `--kb`, the keyboard's
 * height, and `--vvh`, the visible height. A bottom sheet raises itself by `--kb` and caps its height with `--vvh`, so
 * its buttons stay above the keyboard (docs/designs/dashboard.md, Dialogs and changes).
 */
export function useKeyboardInset(active: boolean): void {
  useEffect(() => {
    const view = typeof window === 'undefined' ? null : window.visualViewport
    if (!active || !view) return
    const root = document.documentElement
    const update = () => {
      const size = {
        layoutHeight: root.clientHeight,
        height: view.height,
        offsetTop: view.offsetTop,
        scale: view.scale,
      }
      root.style.setProperty('--kb', `${keyboardInset(size)}px`)
      root.style.setProperty('--vvh', `${Math.round(view.height)}px`)
    }
    update()
    view.addEventListener('resize', update)
    view.addEventListener('scroll', update)
    return () => {
      view.removeEventListener('resize', update)
      view.removeEventListener('scroll', update)
      root.style.removeProperty('--kb')
      root.style.removeProperty('--vvh')
    }
  }, [active])
}
