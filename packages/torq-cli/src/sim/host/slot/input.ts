// What a person does with the sim, as scrcpy's control messages (docs/designs/sim-host.md, "The live connection"). It
// remembers which fingers are down, so that none stays down when its owner is gone or the video starts again.
//
// The sim's clipboard is one value, and an app reads it when it gets to the paste key, not when the value is set. So one
// paste goes at a time, and what comes after it waits in one queue, which keeps the order of text, keys and new touches.
import {
  ACTION,
  askClipboardMessage,
  clipboardMessage,
  keyMessage,
  scrollMessage,
  textMessage,
  touchMessage,
  type Answer,
} from '../../scrcpy/control'
import { readFileSync } from 'node:fs'
import type { DroppedInput, Input, Key, SettingInput } from '../protocol'
import type { PastePreview } from './preview'

/** The stream that takes input now, and the size of its pictures. */
export interface Target {
  width: number
  height: number
  write(message: Uint8Array): void
}

/** A text up to this long is typed. Typing is slow, and Android drops input that waited 10 seconds. */
const TYPED_AT_ONCE = 20
/** What one typed character or one key takes on a slow sim, one that draws in software. It can be 70 ms elsewhere. */
const TYPE_MS = 200
/** Android drops what has waited longer. */
const STALE_MS = 10_000
/**
 * A web view reads the clipboard a moment after it has handled the paste key, and nothing says when. With 4 busy
 * programs beside it on a GitHub runner, a wait of 200 ms lost up to 4 pastes of 80, and one of 600 ms none.
 */
const PASTE_SETTLE_MS = 600
const spike = (name: string, own: number): number => {
  try {
    const asked = Number.parseInt(readFileSync(`/data/box/${name}`, 'utf8'), 10)
    return Number.isNaN(asked) ? own : asked
  } catch {
    return own
  }
}
/**
 * A web view keeps the clipboard it knows until Android tells its app of a new one, which can come after a paste key
 * that is pressed at once: it then pastes the text before again.
 */
const TOLD_MS = 100
/** An app that does not answer holds nothing up for longer than this: Android has dropped the paste key by then. */
const READ_MS = 12_000
/** What may wait. A text that waits is joined to the one before it, so only the characters bound a long paste. */
const QUEUE_ENTRIES = 200
const QUEUE_CHARS = 20_000
/** The messages of one paste do not come further apart than this, over a slow link too. */
const QUIET_MS = 1000

export interface Timers {
  now: () => number
  /** Runs `run` after `ms`. Returns what calls it off. */
  after: (ms: number, run: () => void) => () => void
}

export const realTimers: Timers = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}

type Waiting = Exclude<Input, SettingInput>

/** Android's key codes. */
const KEYCODES: Record<Key, number> = {
  back: 4,
  home: 3,
  recents: 187,
  enter: 66,
  backspace: 67,
  delete: 112,
  tab: 61,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
}
const PASTE_KEY = 279

/** A place as the page sends it, from 0 to 1. */
interface Spot {
  x: number
  y: number
}

/** As far as one message scrolls. */
const WHEEL_STEPS = 16
const wheel = (steps: number): number => Math.max(-WHEEL_STEPS, Math.min(WHEEL_STEPS, steps))

/** The last picture point is one before the size. */
const place = ({ x, y }: Spot, { width, height }: Target) => ({
  x: Math.min(width - 1, Math.round(x * width)),
  y: Math.min(height - 1, Math.round(y * height)),
  width,
  height,
})

const finger = (target: Target, action: number, id: number, spot: Spot): void =>
  target.write(
    touchMessage({
      ...place(spot, target),
      action,
      pointerId: BigInt(id),
      pressure: action === ACTION.up ? 0 : 1,
      actionButton: 0,
      buttons: 0,
    }),
  )

export class SlotInput {
  private readonly down = new Map<number, Spot>()
  private readonly timers: Timers
  private readonly log: (line: string) => void
  private readonly dropped: (why: DroppedInput) => void
  private readonly preview: Pick<PastePreview, 'hidden' | 'hide' | 'rest'> | null
  /** Empty unless a paste is pending. */
  private queue: Waiting[] = []
  /**
   * The paste that the app may not have read yet. `set` once the server has set its clipboard, `pressed` once the paste
   * key is sent. With the sequence 0 it is not sent at all yet: it waits until Android will not show it.
   */
  private paste: { sequence: bigint; set: boolean; pressed: boolean; cancel: () => void } | null = null
  private pastes = 0n
  /** When the sim has typed all it was given, keys too, by the slot's guess. */
  private typedUntil = 0
  /**
   * Something did not fit: no text and no key is taken until the queue is empty and the rest of that paste has come, so
   * that no piece of it and no Enter follows half a text.
   */
  private full = false
  /** When that began, or when a piece of a paste was last refused. */
  private refusedAt = 0
  private closed = false

  /** `target` is null while no stream takes input. What comes then is dropped. */
  constructor(
    private readonly target: () => Target | null,
    options: {
      timers?: Timers
      log?: (line: string) => void
      /** Something of the person who still drives will not reach the sim. */
      dropped?: (why: DroppedInput) => void
      /** What Android shows of a paste, which is hidden before one goes. */
      preview?: Pick<PastePreview, 'hidden' | 'hide' | 'rest'>
    } = {},
  ) {
    this.timers = options.timers ?? realTimers
    this.log = options.log ?? (() => undefined)
    this.dropped = options.dropped ?? (() => undefined)
    this.preview = options.preview ?? null
  }

  apply(input: Waiting): void {
    if (this.closed) return
    if (this.target() === null) return void (input.t === 'text' && this.dropped('lost'))
    if (this.full && this.queue.length === 0 && this.timers.now() - this.refusedAt >= QUIET_MS) this.full = false
    if (this.paste !== null && !this.onSim(input)) return this.wait(input)
    // A tap or a scroll is no piece of a paste, and who makes it sees the sim.
    if (this.full && (input.t === 'text' || input.t === 'key')) return this.refuse(input)
    this.send(input)
  }

  /** Typing does not put off the end of it, or a person who types on would never be heard again. */
  private refuse(input: Waiting): void {
    if (input.t === 'text' && input.text.length > TYPED_AT_ONCE) this.refusedAt = this.timers.now()
  }

  /** A finger that is on the sim already is not held back, or it would stay down. Unless some of it waits: order. */
  private onSim(input: Waiting): boolean {
    if (input.t !== 'touch' || !this.down.has(input.id)) return false
    return !this.queue.some((one) => one.t === 'touch' && one.id === input.id)
  }

  /**
   * The server sets the clipboard and says so, and the slot presses the paste key. Then the server sends the clipboard
   * that was asked for, once the app has handled that key. An answer that is late, to the paste before, comes before
   * this one's clipboard is set.
   */
  answered(answer: Answer): void {
    const paste = this.paste
    if (paste === null) return
    if (answer.t === 'set' || paste.set) console.log('SPIKE', answer.t === 'set' ? 'set' : 'read', Date.now())
    if (answer.t === 'set') {
      if (answer.sequence !== paste.sequence || paste.set) return
      paste.set = true
      if (!paste.pressed) this.after(TOLD_MS, () => this.press())
    } else if (paste.set && paste.pressed) {
      // It has handled what was typed before that too.
      this.typedUntil = 0
      this.after(spike('settle', PASTE_SETTLE_MS), () => this.next())
    }
  }

  /** What the pending paste does next, in place of what it waited for. */
  private after(ms: number, run: () => void): void {
    if (this.paste === null) return
    this.paste.cancel()
    this.paste.cancel = this.timers.after(ms, run)
  }

  private press(): void {
    const target = this.target()
    if (this.paste === null) return
    if (target === null) return this.next()
    this.paste.pressed = true
    for (const action of [ACTION.down, ACTION.up])
      target.write(keyMessage({ action, keycode: PASTE_KEY, repeat: 0, metaState: 0 }))
    this.ask()
  }

  /** Asks for the clipboard, whose answer lets the next paste go. */
  private ask(): void {
    this.target()?.write(askClipboardMessage())
    this.after(READ_MS, () => this.next())
  }

  /**
   * Lifts every finger where it last was, and drops what waits: whoever sent it may not have the sim any more. Without a
   * stream the fingers stay, for the next one. A paste whose key is pressed stays pending, so that the next one can't
   * replace its clipboard. One whose key is not pressed yet is dropped too.
   */
  lift(): void {
    const unpressed = this.unpressed()
    if (this.queue.length > 0 || unpressed) this.log('Input that waited behind a paste was not sent')
    this.queue = []
    this.full = false
    if (unpressed) {
      this.paste?.cancel()
      this.paste = null
      this.preview?.rest()
    }
    const target = this.target()
    if (target === null) return
    for (const [id, spot] of this.down) finger(target, ACTION.up, id, spot)
    this.down.clear()
  }

  /** The stream started again, for the same person: they are told when something of theirs is gone. */
  restarted(): void {
    this.tellLost()
    this.lift()
    const paste = this.paste
    if (paste === null || !paste.pressed) return
    // Its paste key may still wait in Android, and the answers to it went with the stream before. The new server's copy
    // key comes after it.
    paste.set = true
    this.ask()
  }

  /** The session is over: nothing more is sent. */
  close(): void {
    this.closed = true
    this.queue = []
    this.paste?.cancel()
    this.paste = null
  }

  private tellLost(): void {
    if (this.unpressed() || this.queue.some((one) => one.t === 'text')) this.dropped('lost')
  }

  /** The clipboard of a paste is on its way, and its key is not pressed. */
  private unpressed(): boolean {
    return this.paste !== null && this.paste.sequence !== 0n && !this.paste.pressed
  }

  private wait(input: Waiting): void {
    const last = this.queue.at(-1)
    // Only the newest place of a finger that waits matters.
    if (input.t === 'touch' && input.phase === 'move' && last?.t === 'touch' && last.phase === 'move')
      if (last.id === input.id) return void this.queue.splice(-1, 1, input)
    // A wheel turns many times a second, and would fill the queue.
    if (input.t === 'scroll' && last?.t === 'scroll')
      return void this.queue.splice(-1, 1, {
        ...input,
        dx: wheel(last.dx + input.dx),
        dy: wheel(last.dy + input.dy),
      })
    // The end of a touch is always taken, or its finger would stay down.
    if (!(input.t === 'touch' && input.phase === 'up')) {
      const chars = this.queue.reduce((sum, one) => sum + (one.t === 'text' ? one.text.length : 0), 0)
      const fits = input.t === 'text' ? chars + input.text.length <= QUEUE_CHARS : this.queue.length < QUEUE_ENTRIES
      if (!fits && !this.full) {
        this.full = true
        this.refusedAt = this.timers.now()
        this.log('Too much input waits behind a paste: what came after it was not sent')
        this.dropped('too_much')
      }
      if (this.full) return this.refuse(input)
    }
    if (input.t === 'text' && last?.t === 'text')
      return void this.queue.splice(-1, 1, { t: 'text', text: last.text + input.text })
    this.queue.push(input)
  }

  /** When the sim has typed what it was given: now, when it has already. */
  private typing(): number {
    return Math.max(this.timers.now(), this.typedUntil)
  }

  /** Sends what waited, up to the next paste. */
  private next(): void {
    if (this.target() === null && (this.queue.length > 0 || this.unpressed())) {
      this.log('Input that waited behind a paste was not sent')
      this.tellLost()
      this.queue = []
    }
    this.paste = null
    while (this.paste === null && this.queue.length > 0) this.send(this.queue.shift() as Waiting)
    if (this.queue.length === 0 && this.paste === null) this.preview?.rest()
  }

  private send(input: Waiting): void {
    const target = this.target()
    if (target === null) return
    switch (input.t) {
      case 'touch': {
        const { phase, id, x, y } = input
        if (phase !== 'down' && !this.down.has(id)) return
        if (phase === 'up') this.down.delete(id)
        else this.down.set(id, { x, y })
        return finger(target, ACTION[phase], id, { x, y })
      }
      case 'scroll':
        // A browser's positive deltaY shows what is further down, which is a negative step on Android.
        return target.write(
          scrollMessage({ ...place(input, target), hscroll: input.dx, vscroll: -input.dy, buttons: 0 }),
        )
      case 'key':
        for (const action of [ACTION.down, ACTION.up])
          target.write(keyMessage({ action, keycode: KEYCODES[input.key], repeat: 0, metaState: 0 }))
        this.typedUntil = Math.min(this.timers.now() + STALE_MS, this.typing() + TYPE_MS)
        return
      case 'text':
        return this.text(target, input.text)
    }
  }

  private text(target: Target, text: string): void {
    const now = this.timers.now()
    const until = this.typing() + text.length * TYPE_MS
    // scrcpy leaves out what a keyboard can't type. Many short texts at once are too slow to type, like a long one.
    if (/^[\x20-\x7e]*$/.test(text) && text.length <= TYPED_AT_ONCE && until - now <= TYPED_AT_ONCE * TYPE_MS) {
      this.typedUntil = until
      return target.write(textMessage(text))
    }
    const hidden = this.preview?.hidden ?? true
    // Also when it is hidden: it then stays so for this one.
    const ready = this.preview?.hide()
    if (!hidden) {
      // The text waits in its place, so that a hand-back meanwhile drops it like the rest.
      this.queue.unshift({ t: 'text', text })
      const paste = { sequence: 0n, set: false, pressed: false, cancel: () => undefined }
      this.paste = paste
      return void ready?.then(() => {
        if (this.paste === paste) this.next()
      })
    }
    const sequence = ++this.pastes
    target.write(clipboardMessage({ sequence, paste: false, text }))
    this.paste = { sequence, set: false, pressed: false, cancel: () => undefined }
    // The server takes one message after another, so the key is right after the clipboard also when it says nothing.
    this.after(READ_MS, () => this.press())
  }
}
