// An Android that takes scrcpy's control messages as a real one does, on a clock of its own: the clipboard is one
// value, a paste reads it when the app gets to the paste key, which is a while after it was set, the app takes one
// input after another, and input older than 10 seconds is dropped. The server takes one message after another, and
// waits for the app when it is asked for the clipboard. A character takes what it took on a GitHub runner.
import type { Timers } from '../src/sim/host/slot/input'
import type { Answer } from '../src/sim/scrcpy/control'

const TYPE_MS = 180
const STALE_MS = 10_000
const ACK_MS = 5

export class FakeAndroid {
  /** What the app's text field holds. */
  field = ''
  clipboard = ''
  /** How long the app takes to paste. */
  pasteMs = 400
  /** How long after that it reads the clipboard. A page in a web view asks for it later. */
  lateMs = 0
  /** How long after it was set the app is told. A web view pastes the text it knows until then. 0: it asks Android. */
  toldMs = 0
  private known = ''
  /** Whether the server answers. */
  answers = true
  /** Every clipboard that was set. */
  readonly pasted: string[] = []
  /** What the server says, as the slot hears it. */
  onAnswer: (answer: Answer) => void = () => undefined

  now = 0
  private freeAt = 0
  /** What the server has not taken yet, while it waits for the app. */
  private messages: Uint8Array[] = []
  private waiting = false
  private server = 0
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
  private input(cost: number, run: () => unknown): void {
    const arrived = this.now
    const starts = Math.max(this.now, this.freeAt)
    if (starts - arrived > STALE_MS) return
    this.freeAt = starts + cost
    this.timers.after(this.freeAt - this.now, () => void run())
  }

  /** The stream started again: what the old server had still to say or to take is gone, and what the app has not is not. */
  newServer(): void {
    this.messages = []
    this.waiting = false
    this.server++
  }

  private pasteKey(): void {
    const paste = (): void => void (this.field += this.toldMs > 0 ? this.known : this.clipboard)
    const late = (): unknown => this.timers.after(this.lateMs, paste)
    this.input(this.pasteMs, this.lateMs === 0 ? paste : late)
  }

  write = (message: Uint8Array): void => {
    this.messages.push(message)
    this.take()
  }

  private take(): void {
    while (!this.waiting && this.messages.length > 0) this.handle(this.messages.shift() as Uint8Array)
  }

  private handle(message: Uint8Array): void {
    const view = new DataView(message.buffer, message.byteOffset, message.byteLength)
    const read = (from: number): string => new TextDecoder().decode(message.subarray(from))
    if (message[0] === 1) {
      for (const letter of read(5)) this.input(TYPE_MS, () => void (this.field += letter))
    } else if (message[0] === 9) {
      const sequence = view.getBigUint64(1)
      this.clipboard = read(14)
      this.pasted.push(this.clipboard)
      const text = this.clipboard
      if (this.toldMs > 0) this.timers.after(this.toldMs, () => void (this.known = text))
      if (message[9] === 1) this.pasteKey()
      if (sequence !== 0n && this.answers) this.timers.after(ACK_MS, () => this.onAnswer({ t: 'set', sequence }))
    } else if (message[0] === 8) {
      this.waiting = true
      const { server } = this
      this.timers.after(Math.max(this.now, this.freeAt) - this.now + ACK_MS, () => {
        if (server !== this.server) return
        this.waiting = false
        if (this.answers) this.onAnswer({ t: 'clipboard' })
        this.take()
      })
    } else if (message[0] === 0 && message[1] === 0) {
      const code = view.getUint32(2)
      if (code === 279) this.pasteKey()
      if (code === 66) this.input(TYPE_MS, () => void (this.field += '\n'))
      if (code === 67) this.input(TYPE_MS, () => void (this.field = this.field.slice(0, -1)))
    } else if (message[0] === 2 && message[1] === 0) this.input(1, () => void (this.field += '[tap]'))
  }
}
