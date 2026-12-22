// What a person's pointer, wheel and keys become for the sim.
import type { Input, Key, PageMessage } from '../../../torq-cli/src/sim/host/protocol'
import type { LIMITS } from '../../../torq-cli/src/sim/host/protocol'

export const TYPED_LENGTH = 300 satisfies (typeof LIMITS)['typedLength']

const within = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** Where a pointer is on the screen, from 0 to 1. */
export function spotOf(
  box: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  return {
    x: within((clientX - box.left) / box.width, 0, 1),
    y: within((clientY - box.top) / box.height, 0, 1),
  }
}

/** The browser's wheel in the sim's steps: 100 pixels are one. */
export function wheelSteps(deltaX: number, deltaY: number, deltaMode: number): { dx: number; dy: number } {
  // Lines and pages, which some mice report, in pixels.
  const unit = deltaMode === 1 ? 33 : deltaMode === 2 ? 800 : 1
  const steps = (delta: number): number => within((delta * unit) / 100, -16, 16)
  return { dx: steps(deltaX), dy: steps(deltaY) }
}

const KEYS: Record<string, Key> = {
  Enter: 'enter',
  Backspace: 'backspace',
  Delete: 'delete',
  Tab: 'tab',
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
}

/** A character that is always in the typing field, so that a phone's keyboard has something to delete. */
export const KEPT = ' '

/**
 * What the typing field holds after an edit, as messages: an empty field is a delete, and a new line that was typed is
 * Enter. In a text that was pasted it is part of the text, as when a phone pastes: an Enter for each line would send or
 * submit what an app takes at Enter, line by line.
 */
export function typed(value: string, pasted = false): Extract<Input, { t: 'key' | 'text' }>[] {
  if (value === '') return [{ t: 'key', key: 'backspace' }]
  const added = value.startsWith(KEPT) ? value.slice(1) : value.endsWith(KEPT) ? value.slice(0, -1) : value
  const messages: Extract<Input, { t: 'key' | 'text' }>[] = []
  let part = ''
  const flush = (): void => {
    if (part !== '') messages.push({ t: 'text', text: part })
    part = ''
  }
  // Letter by letter, so that no surrogate pair is cut in two.
  for (const letter of added.replace(/\r\n?/g, '\n')) {
    if (letter === '\n' && !pasted) {
      flush()
      messages.push({ t: 'key', key: 'enter' })
      continue
    }
    if (part.length + letter.length > TYPED_LENGTH) flush()
    part += letter
  }
  flush()
  return messages
}

/** Null for what stays with the browser: Escape, its shortcuts and keys the sim has no use for. */
export function keyInput(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey?: boolean
}): Extract<Input, { t: 'key' | 'text' }> | null {
  // AltGr, which types characters on many keyboards, shows as Ctrl and Alt together.
  const typed = Array.from(event.key).length === 1
  if (event.metaKey || (event.ctrlKey !== event.altKey && (event.ctrlKey || !typed))) return null
  // Shift and Tab is the way back out of the sim, and Alt with a letter opens a browser's menu. A Mac's Option types
  // other characters, which still reach the sim.
  if (event.key === 'Tab' && event.shiftKey) return null
  if (event.altKey && !event.ctrlKey && /^[a-z0-9]$/i.test(event.key)) return null
  const key = KEYS[event.key]
  if (key !== undefined) return { t: 'key', key }
  return typed ? { t: 'text', text: event.key } : null
}

export interface Fingers {
  down: (pointer: number, spot: { x: number; y: number }) => void
  move: (pointer: number, spot: { x: number; y: number }) => void
  up: (pointer: number, spot?: { x: number; y: number }) => void
  scroll: (spot: { x: number; y: number }, steps: { dx: number; dy: number }) => void
  /** The sim is not this person's any more: the gate has lifted the fingers. */
  forget: () => void
}

/** Up to two fingers. Moves and the wheel are sent once for each drawn frame. */
export function openFingers(send: (message: PageMessage) => void, frame: (run: () => void) => void): Fingers {
  const held = new Map<number, { id: number; x: number; y: number; moved: boolean }>()
  let wheel: { x: number; y: number; dx: number; dy: number } | null = null
  let waiting = false

  function flush(): void {
    waiting = false
    for (const finger of held.values()) {
      if (!finger.moved) continue
      finger.moved = false
      send({ t: 'touch', phase: 'move', id: finger.id, x: finger.x, y: finger.y })
    }
    if (wheel === null) return
    const { x, y, dx, dy } = wheel
    wheel = null
    if (dx !== 0 || dy !== 0) send({ t: 'scroll', x, y, dx: within(dx, -16, 16), dy: within(dy, -16, 16) })
  }

  function later(): void {
    if (waiting) return
    waiting = true
    frame(flush)
  }

  return {
    down(pointer, spot) {
      if (held.size >= 2 || held.has(pointer)) return
      const id = [...held.values()].some((finger) => finger.id === 0) ? 1 : 0
      held.set(pointer, { id, ...spot, moved: false })
      send({ t: 'touch', phase: 'down', id, ...spot })
    },
    move(pointer, spot) {
      const finger = held.get(pointer)
      if (finger === undefined) return
      Object.assign(finger, spot, { moved: true })
      later()
    },
    up(pointer, spot) {
      const finger = held.get(pointer)
      if (finger === undefined) return
      // The last move goes first, so that the finger lifts from where it went.
      flush()
      held.delete(pointer)
      send({ t: 'touch', phase: 'up', id: finger.id, x: spot?.x ?? finger.x, y: spot?.y ?? finger.y })
    },
    scroll(spot, steps) {
      wheel = { ...spot, dx: (wheel?.dx ?? 0) + steps.dx, dy: (wheel?.dy ?? 0) + steps.dy }
      later()
    },
    forget() {
      held.clear()
      wheel = null
    },
  }
}
