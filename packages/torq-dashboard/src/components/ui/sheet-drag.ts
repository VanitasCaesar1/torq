import { useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { motion } from '@/motion.generated'

type Options = {
  /** The sheet's own element and its scrim. */
  sheet: RefObject<HTMLElement | null>
  scrim: RefObject<HTMLElement | null>
  /** False while an action is in flight, or once the sheet's input has text: the drag does nothing. */
  enabled: boolean
  onClose: () => void
  reducedMotion: boolean
}

type Sample = { y: number; t: number }

/**
 * Drag to dismiss, for a bottom sheet (docs/designs/dashboard.md, Motion). Only a vertical drag that starts on the
 * handle moves the sheet. It follows the finger 1:1, and the scrim fades with it. Dragged upward it resists, at most
 * `sheetOverdrag` px. A release faster than `sheetDismissSpeed` or past `sheetDismissDistance` of the height closes
 * it with --ease-enter, in the shorter of the exit time and `gain × remaining ÷ speed`, never under the floor. Any
 * other release returns it over --dur-base. Under reduced motion it fades out where it is, or returns at once.
 */
/** The sheet's offset for a finger travel: 1:1 downward, resisted upward and never more than the overdrag. */
export function dragOffset(travel: number): number {
  return travel >= 0 ? travel : -motion.sheetOverdrag * (1 - 1 / (1 + -travel / 48))
}

/** How long the exit takes: the rest of the way at the finger's speed, scaled for the curve, within its bounds. */
export function exitTime(remaining: number, speed: number): number {
  return Math.max(
    motion.sheetExitFloor,
    Math.min(motion.durSlowExit, (motion.sheetExitGain * remaining) / Math.max(speed, 0.001)),
  )
}

export function useSheetDrag({ sheet, scrim, enabled, onClose, reducedMotion }: Options) {
  const drag = useRef<{ startY: number; samples: Sample[]; id: number; height: number } | null>(null)

  const move = (el: HTMLElement, offset: number, height: number) => {
    el.style.transition = 'none'
    el.style.transform = `translateY(${offset}px)`
    const bar = scrim.current
    if (bar) {
      bar.style.transition = 'none'
      bar.style.opacity = String(offset > 0 ? 1 - Math.min(1, offset / height) : 1)
    }
  }

  const clear = () => {
    for (const el of [sheet.current, scrim.current]) {
      if (!el) continue
      el.style.transition = ''
      el.style.transform = ''
      el.style.opacity = ''
    }
  }

  const rest = (el: HTMLElement) => {
    if (reducedMotion) return clear()
    el.style.transition = `transform ${motion.durBase}ms var(--ease-enter)`
    el.style.transform = 'translateY(0px)'
    if (scrim.current) {
      scrim.current.style.transition = `opacity ${motion.durBase}ms var(--ease-fade)`
      scrim.current.style.opacity = '1'
    }
    window.setTimeout(clear, motion.durBase)
  }

  const finish = (el: HTMLElement, offset: number, height: number, speed: number) => {
    const bar = scrim.current
    if (reducedMotion) {
      el.style.transition = `opacity ${motion.durBaseExit}ms var(--ease-fade)`
      el.style.opacity = '0'
      if (bar) bar.style.transition = `opacity ${motion.durBaseExit}ms var(--ease-fade)`
      if (bar) bar.style.opacity = '0'
      window.setTimeout(onClose, motion.durBaseExit)
      return
    }
    // ease-enter starts at several times its average speed, so the sheet doesn't start slower than the finger did.
    const remaining = height - offset
    const time = exitTime(remaining, speed)
    el.style.transition = `transform ${time}ms var(--ease-enter)`
    el.style.transform = `translateY(${height}px)`
    if (bar) {
      bar.style.transition = `opacity ${time}ms var(--ease-fade)`
      bar.style.opacity = '0'
    }
    window.setTimeout(onClose, time)
  }

  const handlers = {
    onPointerDown(event: ReactPointerEvent<HTMLElement>) {
      const el = sheet.current
      if (!enabled || !el || event.button > 0) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = {
        startY: event.clientY,
        samples: [{ y: event.clientY, t: event.timeStamp }],
        id: event.pointerId,
        height: el.getBoundingClientRect().height,
      }
    },
    onPointerMove(event: ReactPointerEvent<HTMLElement>) {
      const el = sheet.current
      const state = drag.current
      if (!el || !state || state.id !== event.pointerId) return
      const travel = event.clientY - state.startY
      // Upward, the sheet resists: 16 × (1 − 1 / (1 + d / 48)), so never more than the overdrag.
      const offset = dragOffset(travel)
      state.samples.push({ y: event.clientY, t: event.timeStamp })
      if (state.samples.length > 6) state.samples.shift()
      move(el, offset, state.height)
    },
    onPointerUp(event: ReactPointerEvent<HTMLElement>) {
      const el = sheet.current
      const state = drag.current
      drag.current = null
      if (!el || !state || state.id !== event.pointerId) return
      const travel = event.clientY - state.startY
      const first = state.samples[0]!
      const last = state.samples[state.samples.length - 1]!
      const speed = last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0
      if (travel > 0 && (speed > motion.sheetDismissSpeed || travel / state.height > motion.sheetDismissDistance)) {
        finish(el, travel, state.height, Math.max(speed, 0))
      } else rest(el)
    },
    onPointerCancel() {
      const el = sheet.current
      drag.current = null
      if (el) rest(el)
    },
  }
  return handlers
}
