// What a person did with the sim, as marks for the tape (docs/designs/sim-host.md, "The tape"). A page sends every
// finger's way and every key, so what follows the same thing at once is one mark: `Typed 8 characters`.
import type { Input, Key, SettingInput } from '../protocol'

export interface Doings {
  saw: (input: Input) => void
  /** Writes the mark that waits for more of the same. */
  flush: () => void
  tick: () => void
}

/** Longer apart, the same thing is a new mark. */
const PAUSE_MS = 1000
/** A finger that went further than this part of the screen swiped. */
const SWIPE = 0.03

const KEY_NAMES: Record<Key, string> = {
  back: 'Back',
  home: 'Home',
  recents: 'Recents',
  enter: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  tab: 'Tab',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
}

function settingText({ name, value }: SettingInput): string {
  if (name === 'night') return value === 'on' ? 'Turned dark mode on' : 'Turned dark mode off'
  if (name === 'text') return value === 'default' ? 'Set the text to its normal size' : `Set the text to ${value}`
  if (name === 'rotate') return `Turned the sim to ${value}`
  return value === 'offline' ? 'Took the sim offline' : 'Took the sim online'
}

export function openDoings(options: {
  now: () => number
  /** `at` is on the clock of `now`: when it began. */
  mark: (at: number, text: string) => void
}): Doings {
  const { now, mark } = options
  const fingers = new Map<number, { x: number; y: number }>()
  let waiting: { what: string; count: number; at: number; last: number } | null = null

  function flush(): void {
    if (waiting === null) return
    const { what, count, at } = waiting
    waiting = null
    if (what === 'Typed') mark(at, `Typed ${count} ${count === 1 ? 'character' : 'characters'}`)
    else mark(at, count === 1 || what === 'Scrolled' ? what : `${what} ${count} times`)
  }

  function did(what: string, count = 1): void {
    if (waiting !== null && (waiting.what !== what || now() - waiting.last >= PAUSE_MS)) flush()
    waiting =
      waiting === null
        ? { what, count, at: now(), last: now() }
        : { ...waiting, count: waiting.count + count, last: now() }
  }

  return {
    flush,
    saw(input) {
      if (input.t === 'scroll') did('Scrolled')
      // Its text can be a password, so only its length is told.
      else if (input.t === 'text') did('Typed', Array.from(input.text).length)
      else if (input.t === 'key') did(`Pressed ${KEY_NAMES[input.key]}`)
      else if (input.t === 'setting') {
        flush()
        mark(now(), settingText(input))
      } else if (input.phase === 'down') fingers.set(input.id, input)
      else if (input.phase === 'up') {
        const from = fingers.get(input.id)
        fingers.delete(input.id)
        if (from !== undefined) did(Math.hypot(input.x - from.x, input.y - from.y) > SWIPE ? 'Swiped' : 'Tapped')
      }
    },
    tick() {
      if (waiting !== null && now() - waiting.last >= PAUSE_MS) flush()
    },
  }
}
