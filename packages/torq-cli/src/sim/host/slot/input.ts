// What a person does with the sim, as scrcpy's control messages (docs/designs/sim-host.md, "The live connection"). It
// remembers which fingers are down, so that none stays down when its owner is gone or the video starts again.
//
// The sim's clipboard is one value, and an app reads it when it gets to the paste key, not when the value is set. So one
// paste goes at a time, and what comes after it waits in one queue, which keeps the order of text, keys and new touches.
import { ACTION, clipboardMessage, keyMessage, scrollMessage, textMessage, touchMessage } from '../../scrcpy/control'
import type { Input, Key, SettingInput } from '../protocol'

/** The stream that takes input now, and the size of its pictures. */
export interface Target {
  width: number
  height: number
  write(message: Uint8Array): void
}

/** A text up to this long is typed. Typing is slow, and Android drops input that waited 10 seconds. */
const TYPED_AT_ONCE = 20
/** What one typed character takes on a sim. */
const TYPE_MS = 70
/**
 * The server answers when it has set the clipboard and queued the paste key, not when the app has read the clipboard.
 * On a sim that draws in software, typing lost letters with one paste every 200 ms and none with one every 400 ms.
 */
const PASTE_SETTLE_MS = 600
/** A server that does not answer holds nothing up for longer than this. */
const ACK_MS = 2000
/** What may wait. A text that waits is joined to the one before it, so only the characters bound a long paste. */
const QUEUE_ENTRIES = 200
const QUEUE_CHARS = 20_000

export interface Timers {
  now: () => number
  /** Runs `run` after `ms`. Returns what calls it off. */
  after: (ms: number, run: () => void) => () => void
}

const realTimers: Timers = {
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

/** A place as the page sends it, from 0 to 1. */
interface Spot {
  x: number
  y: number
}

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
  /** Empty unless a paste is pending. */
  private queue: Waiting[] = []
  /** The paste that the app may not have read yet. */
  private paste: { sequence: bigint; cancel: () => void } | null = null
  private pastes = 0n
  /** When the sim has typed all it was given. A paste key waits behind those keys. */
  private typedUntil = 0
  /** Something did not fit: nothing more is taken until the queue is empty, so no Enter follows half a text. */
  private full = false
  private closed = false

  /** `target` is null while no stream takes input. What comes then is dropped. */
  constructor(
    private readonly target: () => Target | null,
    options: { timers?: Timers; log?: (line: string) => void } = {},
  ) {
    this.timers = options.timers ?? realTimers
    this.log = options.log ?? (() => undefined)
  }

  apply(input: Waiting): void {
    if (this.closed || this.target() === null) return
    if (this.paste === null || this.onSim(input)) return this.send(input)
    this.wait(input)
  }

  /** A finger that is on the sim already is not held back, or it would stay down. Unless some of it waits: order. */
  private onSim(input: Waiting): boolean {
    if (input.t !== 'touch' || !this.down.has(input.id)) return false
    return !this.queue.some((one) => one.t === 'touch' && one.id === input.id)
  }

  /** The server has set the clipboard of this sequence. */
  acked(sequence: bigint): void {
    if (this.paste?.sequence !== sequence) return
    this.paste.cancel()
    this.settle(sequence, PASTE_SETTLE_MS)
  }

  /**
   * Lifts every finger where it last was, and drops what waits: whoever sent it may not have the sim any more. Without a
   * stream the fingers stay, for the next one. A paste that is pending stays pending, so that the next one can't replace
   * its clipboard.
   */
  lift(): void {
    if (this.queue.length > 0) this.log('Input that waited behind a paste was not sent')
    this.queue = []
    this.full = false
    const target = this.target()
    if (target === null) return
    for (const [id, spot] of this.down) finger(target, ACTION.up, id, spot)
    this.down.clear()
  }

  /** The session is over: nothing more is sent. */
  close(): void {
    this.closed = true
    this.queue = []
    this.paste?.cancel()
    this.paste = null
  }

  private wait(input: Waiting): void {
    const last = this.queue.at(-1)
    // Only the newest place of a finger that waits matters.
    if (input.t === 'touch' && input.phase === 'move' && last?.t === 'touch' && last.phase === 'move')
      if (last.id === input.id) return void this.queue.splice(-1, 1, input)
    // The end of a touch is always taken, or its finger would stay down.
    if (!(input.t === 'touch' && input.phase === 'up')) {
      const chars = this.queue.reduce((sum, one) => sum + (one.t === 'text' ? one.text.length : 0), 0)
      this.full ||= input.t === 'text' ? chars + input.text.length > QUEUE_CHARS : this.queue.length >= QUEUE_ENTRIES
      if (this.full) return
    }
    if (input.t === 'text' && last?.t === 'text')
      return void this.queue.splice(-1, 1, { t: 'text', text: last.text + input.text })
    this.queue.push(input)
  }

  private settle(sequence: bigint, ms: number): void {
    const typing = Math.max(0, this.typedUntil - this.timers.now())
    this.paste = { sequence, cancel: this.timers.after(typing + ms, () => this.next()) }
  }

  /** Sends what waited, up to the next paste. */
  private next(): void {
    this.paste = null
    if (this.full) this.log('Too much input waits behind a paste: what came after it was not sent')
    if (this.queue.length > 0 && this.target() === null) {
      this.log('Input that waited behind a paste was not sent')
      this.queue = []
    }
    while (this.paste === null && this.queue.length > 0) this.send(this.queue.shift() as Waiting)
    if (this.queue.length === 0) this.full = false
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
        return
      case 'text':
        return this.text(target, input.text)
    }
  }

  private text(target: Target, text: string): void {
    const now = this.timers.now()
    const until = Math.max(now, this.typedUntil) + text.length * TYPE_MS
    // scrcpy leaves out what a keyboard can't type. Many short texts at once are too slow to type, like a long one.
    if (/^[\x20-\x7e]*$/.test(text) && text.length <= TYPED_AT_ONCE && until - now <= TYPED_AT_ONCE * TYPE_MS) {
      this.typedUntil = until
      return target.write(textMessage(text))
    }
    const sequence = ++this.pastes
    target.write(clipboardMessage({ sequence, paste: true, text }))
    this.settle(sequence, ACK_MS)
  }
}
