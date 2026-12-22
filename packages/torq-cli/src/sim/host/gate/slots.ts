// The gate's side of one slot (docs/designs/sim-host.md, "A session" and "Between gate and slot"): the socket it keeps
// open, what state the slot is in, and the files and the order it sends. The slot is a stranger: what it says goes
// through the parsers of `protocol.ts`, and what they refuse is dropped.
import {
  BINARY,
  decodePicture,
  decodeSettings,
  decodeShot,
  LIMITS,
  parseSlotMessage,
  PROTOCOL,
  isPng,
  ProtocolError,
  type GateMessage,
  type OffReason,
  type Picture,
  type SlotMessage,
  type StartOrder,
  type StreamSettings,
} from '../protocol'

export interface SlotSpec {
  name: string
  /** `http://sim-1:7789` */
  url: string
  secret: string
}

type Hello = Extract<SlotMessage, { t: 'hello' }>

export interface SlotEvents {
  hello: (slot: Slot) => void
  message: (slot: Slot, message: Exclude<SlotMessage, Hello>) => void
  shot: (slot: Slot, name: string, png: Uint8Array) => void
  settings: (slot: Slot, settings: StreamSettings) => void
  picture: (slot: Slot, picture: Picture) => void
  closed: (slot: Slot) => void
}

export interface Slot {
  name: string
  /** The boot id of the connection that is open now, or null. */
  boot: () => string | null
  android: () => string | null
  /** The last lines it sent, also after its connection closed. */
  lines: () => string[]
  /** What the slot is when no session has it. */
  condition: () => { state: 'booting' | 'ready' | 'off'; reason: OffReason | null }
  send: (message: GateMessage) => void
  /** The sim's screen as a PNG. Fails when the slot gives none. */
  screen: () => Promise<Uint8Array<ArrayBuffer>>
  /** A request of agent-device's, which the gate has read and written again. `route` has no leading slash. */
  agent: (route: string, init: RequestInit) => Promise<Response>
  /** Tells the slot that its session is over. It exits. */
  end: () => void
  put: (sha256: string, file: string, signal: AbortSignal) => Promise<Response>
  start: (order: StartOrder, signal: AbortSignal) => Promise<Response>
  /** Once a tick: `assigned` says whether a session has the slot. */
  tick: (assigned: boolean) => void
  stop: () => void
}

/** A slot without a connection for this long is `off`. */
export const NO_ANSWER_MS = 180_000
/** This many starts in a row that ended by themselves before `ready` make a slot `broken`. */
const BROKEN_STARTS = 4
/** A used slot that has not gone by then is told again, and its connection closed. */
const LINGER_MS = 10_000
/** A screenshot with its name before it. */
const BINARY_BYTES = LIMITS.shotBytes + 257
/** A slot sends some 30 pictures a second and what the app logs. One that sends this many messages wants to stop the gate. */
const MESSAGES_A_SECOND = 5000
/** It says `hello` when its state changes, which it does three times. */
const HELLOS = 100
/** Refusals of one connection that are written to the gate's log. A slot can send any number. */
const LOGGED = 5
const SCREEN_MS = 10_000
/** A slot that hangs keeps its connection. It is asked this often, and is gone after three without an answer. */
const PING_MS = 20_000
const PINGS = 3

export function openSlot(
  spec: SlotSpec,
  options: {
    now: () => number
    reconnectMs: number
    log: (line: string) => void
    /** Whether a session was ever given to this start of a slot. */
    used: (boot: string) => boolean
    events: SlotEvents
  },
): Slot {
  const { now, log, used, events } = options
  const auth = { authorization: `Bearer ${spec.secret}` }
  let socket: WebSocket | null = null
  let hello: Hello | null = null
  let lines: string[] = []
  /** Since when the slot has not said `hello` on a connection. */
  let downSince = now()
  let refused = 0
  let hellos = 0
  let second = { since: 0, count: 0 }
  let failedStarts = 0
  let counted: string | null = null
  /** The starts the gate ended, and those that got to `ready`: neither is one that failed. */
  const spared = new Set<string>()
  let lingering: number | null = null
  let pinged = { at: now(), unanswered: 0 }
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  const drop = (): void => {
    // A start whose connection the gate closes did not end by itself.
    if (hello !== null) spared.add(hello.boot)
    socket?.terminate()
  }

  const refuse = (why: string): void => {
    if (++refused <= LOGGED) log(`Slot ${spec.name}: dropped a message: ${why}`)
  }

  function received(data: string | ArrayBuffer): void {
    // Real time: what counts is how fast they come, not what the clock says.
    if (performance.now() - second.since >= 1000) second = { since: performance.now(), count: 0 }
    if (++second.count > MESSAGES_A_SECOND) {
      refuse('there are too many')
      return drop()
    }
    if (data instanceof ArrayBuffer ? data.byteLength > BINARY_BYTES : data.length > LIMITS.messageBytes) {
      refuse('it is too long')
      return drop()
    }
    try {
      if (data instanceof ArrayBuffer) {
        if (hello === null) return refuse('a picture before hello')
        const bytes = new Uint8Array(data)
        if (bytes[0] === BINARY.settings) return events.settings(self, decodeSettings(bytes))
        if (bytes[0] === BINARY.picture) return events.picture(self, decodePicture(bytes))
        const shot = decodeShot(bytes)
        return events.shot(self, shot.name, shot.png)
      }
      const message = parseSlotMessage(data)
      if (message.t !== 'hello') {
        if (hello === null) return refuse('a message before hello')
        return events.message(self, message)
      }
      if (message.protocol !== PROTOCOL) {
        refuse(`the slot speaks protocol ${message.protocol}, the gate ${PROTOCOL}. Update both to one image`)
        return drop()
      }
      if (++hellos > HELLOS) {
        refuse('it says hello too often')
        return drop()
      }
      hello = message
      lines = message.lines
      if (message.state === 'ready') {
        failedStarts = 0
        spared.add(message.boot)
      }
      events.hello(self)
    } catch (error) {
      // The text of a parser's error names a field, never a value.
      if (error instanceof ProtocolError) return refuse(error.message)
      log(`Slot ${spec.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function closed(): void {
    socket = null
    const last = hello
    hello = null
    if (last !== null) {
      downSince = now()
      if (last.state === 'booting' && !spared.has(last.boot) && counted !== last.boot) {
        counted = last.boot
        failedStarts++
      }
    }
    if (stopped) return
    if (last !== null) events.closed(self)
    timer = setTimeout(connect, options.reconnectMs)
  }

  function connect(): void {
    if (stopped) return
    const next = new WebSocket(`${spec.url.replace(/^http/, 'ws')}/socket`, { headers: auth })
    socket = next
    refused = 0
    hellos = 0
    pinged = { at: now(), unanswered: 0 }
    // Bun's, which the standard type does not know.
    next.addEventListener('pong' as never, () => (pinged.unanswered = 0))
    next.binaryType = 'arraybuffer'
    next.onmessage = (event) => received(event.data as string | ArrayBuffer)
    next.onclose = closed
  }

  const self: Slot = {
    name: spec.name,
    boot: () => hello?.boot ?? null,
    android: () => hello?.android ?? null,
    lines: () => lines,
    condition() {
      if (hello?.state === 'no_sdk') return { state: 'off', reason: 'no_sdk' }
      if (failedStarts >= BROKEN_STARTS) return { state: 'off', reason: 'broken' }
      if (hello === null)
        return now() - downSince >= NO_ANSWER_MS
          ? { state: 'off', reason: 'no_answer' }
          : { state: 'booting', reason: null }
      return { state: hello.state === 'ready' && !used(hello.boot) ? 'ready' : 'booting', reason: null }
    },
    send: (message) => void socket?.send(JSON.stringify(message)),
    async screen() {
      const answer = await fetch(`${spec.url}/picture`, {
        headers: auth,
        redirect: 'error',
        signal: AbortSignal.timeout(SCREEN_MS),
      })
      const parts: Uint8Array[] = []
      let length = 0
      for await (const part of (answer.body ?? []) as AsyncIterable<Uint8Array>) {
        length += part.byteLength
        if (length > LIMITS.shotBytes) break
        parts.push(part)
      }
      const png = Buffer.concat(parts)
      if (!answer.ok || length > LIMITS.shotBytes || !isPng(png))
        throw new Error('the sim gave no picture of its screen')
      return new Uint8Array(png)
    },
    agent: (route, init) => {
      const headers = new Headers(init.headers)
      headers.set('authorization', auth.authorization)
      // Bun gives up after 5 minutes unless told not to. The caller's signal says when to stop.
      const options = { ...init, headers, redirect: 'error' as const, timeout: false }
      return fetch(`${spec.url}/agent-device/${route}`, options)
    },
    end() {
      if (hello === null) return
      spared.add(hello.boot)
      self.send({ t: 'end' })
    },
    // A slot that was taken over could answer with an address the gate can reach and the slot can't.
    put: (sha256, file, signal) =>
      fetch(`${spec.url}/files/${sha256}`, {
        method: 'PUT',
        headers: auth,
        body: Bun.file(file),
        redirect: 'error',
        signal,
      }),
    start: (order, signal) =>
      fetch(`${spec.url}/start`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify(order),
        redirect: 'error',
        signal,
      }),
    tick(assigned) {
      if (hello !== null && Math.abs(now() - pinged.at) >= PING_MS) {
        if (pinged.unanswered >= PINGS) {
          log(`Slot ${spec.name}: it does not answer any more`)
          return drop()
        }
        pinged = { at: now(), unanswered: pinged.unanswered + 1 }
        socket?.ping()
      }
      if (assigned || hello === null || !used(hello.boot)) {
        lingering = null
        return
      }
      lingering ??= now()
      if (now() - lingering < LINGER_MS) return
      lingering = null
      self.end()
      drop()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      drop()
    },
  }
  connect()
  return self
}
