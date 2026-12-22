// An Android that takes scrcpy's control messages as a real one does, on a clock of its own: the clipboard is one
// value, a paste reads it when the app gets to the paste key, which is a while after it was set, the app takes one
// input after another, and input older than 10 seconds is dropped.
import type { Timers } from '../src/sim/host/slot/input'

const TYPE_MS = 70
const STALE_MS = 10_000
const ACK_MS = 5

export class FakeAndroid {
  /** What the app's text field holds. */
  field = ''
  clipboard = ''
  /** How long the app takes to paste. */
  pasteMs = 400
  /** Whether the server answers a clipboard message. */
  answers = true
  /** Every clipboard that was set. */
  readonly pasted: string[] = []
  /** Says that a clipboard was set, as the slot hears it. */
  onAck: (sequence: bigint) => void = () => undefined

  now = 0
  private freeAt = 0
  private readonly waits = new Set<{ at: number; run: () => void }>()

  readonly timers: Timers = {
    now: () => this.now,
    after: (ms, run) => {
      const wait = { at: this.now + ms, run }
      this.waits.add(wait)
      return () => void this.waits.delete(wait)
    },
  }

  /** Lets time pass, running what is due in its order. */
  pass(ms: number): void {
    const until = this.now + ms
    for (;;) {
      const next = [...this.waits].filter((wait) => wait.at <= until).sort((a, b) => a.at - b.at)[0]
      if (next === undefined) break
      this.waits.delete(next)
      this.now = next.at
      next.run()
    }
    this.now = until
  }

  /** One input for the app, which takes `cost` for it. */
  private input(cost: number, run: () => void): void {
    const arrived = this.now
    const starts = Math.max(this.now, this.freeAt)
    if (starts - arrived > STALE_MS) return
    this.freeAt = starts + cost
    this.timers.after(this.freeAt - this.now, run)
  }

  write = (message: Uint8Array): void => {
    const view = new DataView(message.buffer, message.byteOffset, message.byteLength)
    const read = (from: number): string => new TextDecoder().decode(message.subarray(from))
    if (message[0] === 1) {
      for (const letter of read(5)) this.input(TYPE_MS, () => void (this.field += letter))
    } else if (message[0] === 9) {
      const sequence = view.getBigUint64(1)
      this.clipboard = read(14)
      this.pasted.push(this.clipboard)
      if (message[9] === 1) this.input(this.pasteMs, () => void (this.field += this.clipboard))
      if (sequence !== 0n && this.answers) this.timers.after(ACK_MS, () => this.onAck(sequence))
    } else if (message[0] === 0 && message[1] === 0) {
      const code = view.getUint32(2)
      if (code === 66) this.input(TYPE_MS, () => void (this.field += '\n'))
      if (code === 67) this.input(TYPE_MS, () => void (this.field = this.field.slice(0, -1)))
    } else if (message[0] === 2 && message[1] === 0) this.input(1, () => void (this.field += '[tap]'))
  }
}
