// `GET /v1/sessions/:id/live` (docs/designs/sim-host.md, "The live connection" and "Video"): the session, its tape, its
// log and the sim's screen as they happen, for tokens and for pages. One stream of the slot goes to every viewer as it
// came. A viewer that does not keep up is sent nothing until it has, and then what it needs to be right again, so it
// costs the others nothing and the gate little memory. A person's page also sends what they do.
import type { ServerWebSocket, WebSocketHandler } from 'bun'
import {
  CLOSE,
  encodePicture,
  encodeSettings,
  parsePageMessage,
  ProtocolError,
  type LiveMessage,
  type PageMessage,
  type Picture,
  type RefusedInput,
  type StreamSettings,
} from '../protocol'
import { PICTURE_BYTES } from '../../record'
import type { Caller } from './auth'

export interface LiveData {
  session: string
  /** Null for a page whose view has ended. It is told so and closed. */
  caller: Caller | null
  /** A page of another version of the gate. */
  old: boolean
  /** A page whose session was deleted. */
  gone: boolean
  /** False for `?pictures=0`. */
  pictures: boolean
  /** It gets nothing until it has read what waits for it, and then everything again from `hello`. */
  behind: boolean
  /** It gets no picture until it has read what waits for it, and then those since the last one that stands alone. */
  blind: boolean
  /** The least that waited for it, and since when it has read nothing of that. */
  stuck: { bytes: number; since: number }
  /** The length of the kept pictures it was sent at once, until it has read them. */
  shown: number
  /** Pings in a row without an answer. */
  unanswered: number
  pingedAt: number
  /** When the messages came that it may not send. */
  dropped: number[]
  /** The input of this second. */
  inputs: { since: number; count: number }
  /** The fingers this page has down, and where. */
  fingers: Map<number, { x: number; y: number }>
}

export type Hello = Extract<LiveMessage, { t: 'hello' }>

export interface Live {
  data: (
    session: string,
    caller: Caller | null,
    options: { pictures: boolean; old: boolean; gone?: boolean },
  ) => LiveData
  handlers: WebSocketHandler<LiveData>
  /** Sends a message to everyone who may have it: watchers get no log. */
  publish: (session: string, message: LiveMessage) => void
  /** Sends each viewer its own message, or none. */
  tell: (session: string, message: (caller: Caller) => LiveMessage | null) => void
  settings: (session: string, settings: StreamSettings) => void
  picture: (session: string, picture: Picture) => void
  /** Sends the last message of a session to everyone, and closes. */
  end: (session: string, message: LiveMessage) => void
  /** All who are connected, tokens too. */
  viewers: (session: string) => number
  /** The browsers that watch through a link. One that has two connections counts once. */
  watchers: (session: string) => number
  tick: () => void
}

/** Past this much waiting besides the kept pictures, a viewer gets no more pictures for now. */
const BLIND_BYTES = 512 * 1024
/** And past this much, nothing at all. */
const BEHIND_BYTES = 1024 * 1024
/** The pictures kept since the last one that stands alone. Only a faulty slot gets there. */
const KEPT_BYTES = 8 * 1024 * 1024
const WATCHERS = 10
/** One browser's connections, and one token's. Each can have as much waiting as the limits above say. */
const CONNECTIONS = { view: 3, token: 20 }
/** One that has read nothing for this long is gone, whatever it answers to a ping. */
const STUCK_MS = 45_000
const PING_MS = 15_000
const DRIVER_PING_MS = 5_000
const DROPPED_LIMIT = 20
const INPUTS_A_SECOND = 240

/** The last stream of a session: what a viewer that comes now needs to see the screen. */
interface Stream {
  settings: Uint8Array<ArrayBuffer>
  kept: Uint8Array<ArrayBuffer>[]
  bytes: number
}

type Socket = ServerWebSocket<LiveData>

const idOf = (caller: Caller): string =>
  caller.kind === 'view' ? `view ${caller.view.id}` : `token ${caller.token.id}`

const isWatcher = ({ caller }: LiveData): boolean => caller?.kind === 'view' && !caller.view.opens

export function openLive(options: {
  now: () => number
  /** Whether the token or the view has neither ended nor been revoked. */
  good: (caller: Caller) => boolean
  /** The first message of a connection, or null when there is no such session. */
  hello: (session: string, caller: Caller) => Hello | null
  /** What a person's page sent. Says why it is refused, or null. */
  page: (session: string, view: string, message: PageMessage) => RefusedInput | null
  /** Something came from a page, if only the answer to a ping. */
  heard: (session: string, view: string) => void
  drives: (session: string, view: string) => boolean
  /** A watcher came or went. */
  watched: (session: string) => void
}): Live {
  const rooms = new Map<string, Set<Socket>>()
  const streams = new Map<string, Stream>()

  const watchers = (session: string): number =>
    new Set(
      [...(rooms.get(session) ?? [])].flatMap(({ data }) =>
        isWatcher(data) && data.caller?.kind === 'view' ? [data.caller.view.id] : [],
      ),
    ).size

  function send(socket: Socket, message: LiveMessage): void {
    const { data } = socket
    if (data.behind) return
    if (socket.getBufferedAmount() > data.shown + BEHIND_BYTES) data.behind = true
    else socket.send(JSON.stringify(message))
  }

  /** The screen as it is now, for one that has read everything else. */
  function show(socket: Socket): void {
    const { data } = socket
    const stream = streams.get(data.session)
    if (!data.pictures || !data.blind || data.behind || stream === undefined || stream.kept.length === 0) return
    if (socket.getBufferedAmount() > 0) return
    data.blind = false
    data.shown = stream.bytes
    socket.sendBinary(stream.settings)
    for (const picture of stream.kept) socket.sendBinary(picture)
  }

  function greet(socket: Socket): void {
    const { data } = socket
    const hello = data.caller === null ? null : options.hello(data.session, data.caller)
    if (hello === null) return socket.close(CLOSE.noSession, 'No such session')
    const text = JSON.stringify(hello)
    // It has 400 lines of the log, which must not count as falling behind: the next `hello` would be as long.
    data.shown = Buffer.byteLength(text)
    socket.send(text)
    if (hello.session.state === 'ended') socket.close(1000)
  }

  // Not from inside Bun's `drain` handler: in Bun 1.4, what is sent there can stay in the buffer.
  function caughtUp(socket: Socket): void {
    if (rooms.get(socket.data.session)?.has(socket) !== true || socket.getBufferedAmount() > 0) return
    socket.data.shown = 0
    if (socket.data.behind) {
      Object.assign(socket.data, { behind: false, blind: true })
      greet(socket)
    }
    show(socket)
  }

  /** Lifts the fingers of a page, so that nobody's next tap meets them. */
  function lift({ session, caller, fingers }: LiveData): void {
    if (caller?.kind !== 'view') return
    for (const [id, spot] of fingers) options.page(session, caller.view.id, { t: 'touch', phase: 'up', id, ...spot })
    fingers.clear()
  }

  /** Closes at once what does not read, whose reason would only wait with the rest. */
  function shut(socket: Socket, code: number, reason: string): void {
    if (socket.getBufferedAmount() > 0) socket.terminate()
    else socket.close(code, reason)
  }

  /** Whether it has read nothing of what waits for it for too long. */
  function stuck(socket: Socket): boolean {
    const { data } = socket
    const waiting = socket.getBufferedAmount()
    const { bytes, since } = data.stuck
    if (waiting === 0 || waiting < bytes) data.stuck = { bytes: waiting, since: options.now() }
    else data.stuck = { bytes: waiting, since: bytes === 0 ? options.now() : since }
    return waiting > 0 && options.now() - data.stuck.since >= STUCK_MS
  }

  function drop(socket: Socket): void {
    const at = options.now()
    socket.data.dropped = [...socket.data.dropped.filter((before) => Math.abs(at - before) < 60_000), at]
    if (socket.data.dropped.length >= DROPPED_LIMIT) socket.close(1008, 'This connection only reads')
  }

  function received(socket: Socket, view: string, message: PageMessage): void {
    const { data } = socket
    const at = options.now()
    if (Math.abs(at - data.inputs.since) >= 1000) data.inputs = { since: at, count: 0 }
    // A move that is left out only makes a finger's way coarser. A `down` or an `up` would leave it hanging.
    if (++data.inputs.count > INPUTS_A_SECOND && message.t === 'touch' && message.phase === 'move') return
    if (message.t === 'touch' && message.phase !== 'down' && !data.fingers.has(message.id)) return
    const why = options.page(data.session, view, message)
    if (message.t === 'touch') {
      if (why !== null || message.phase === 'up') data.fingers.delete(message.id)
      else data.fingers.set(message.id, { x: message.x, y: message.y })
    }
    if (why !== null) send(socket, { t: 'refused', what: message.t, why })
  }

  return {
    data: (session, caller, { pictures, old, gone = false }) => ({
      ...{ session, caller, pictures, old, gone },
      behind: false,
      blind: true,
      stuck: { bytes: 0, since: options.now() },
      shown: 0,
      unanswered: 0,
      pingedAt: options.now(),
      dropped: [],
      inputs: { since: 0, count: 0 },
      fingers: new Map(),
    }),
    handlers: {
      maxPayloadLength: 64 * 1024,
      // All that one viewer can have waiting: the kept pictures, what comes until it counts as behind, and `hello`.
      backpressureLimit: 32 * 1024 * 1024,
      sendPings: false,
      open(socket) {
        const { data } = socket
        const { session, caller } = data
        // A browser does not learn why a connection was refused. One that was closed says it.
        if (data.old) return socket.close(CLOSE.oldPage, 'Load the page again')
        if (data.gone) return socket.close(CLOSE.noSession, 'The session was deleted')
        if (caller === null) return socket.close(CLOSE.viewEnded, 'This link has ended')
        const room = rooms.get(session) ?? new Set()
        const same = [...room].filter((one) => one.data.caller !== null && idOf(one.data.caller) === idOf(caller))
        // The oldest go: a page that was loaded again has not always closed its own.
        for (const one of same.slice(0, Math.max(0, same.length + 1 - CONNECTIONS[caller.kind])))
          shut(one, CLOSE.tooMany, 'This browser has too many connections')
        if (caller.kind === 'view') {
          if (!caller.view.opens && same.length === 0 && watchers(session) >= WATCHERS)
            return socket.close(CLOSE.tooMany, `${WATCHERS} people are watching already`)
          for (const one of same) lift(one.data)
          options.heard(session, caller.view.id)
        }
        rooms.set(session, room.add(socket))
        greet(socket)
        show(socket)
        if (isWatcher(data)) options.watched(session)
      },
      message(socket, raw) {
        const { caller, session } = socket.data
        if (caller?.kind !== 'view' || !caller.view.opens || typeof raw !== 'string') return drop(socket)
        options.heard(session, caller.view.id)
        try {
          received(socket, caller.view.id, parsePageMessage(raw))
        } catch (error) {
          if (!(error instanceof ProtocolError)) throw error
          drop(socket)
        }
      },
      pong(socket) {
        const { data } = socket
        data.unanswered = 0
        if (data.caller?.kind === 'view') options.heard(data.session, data.caller.view.id)
      },
      drain(socket) {
        const { behind, blind, shown } = socket.data
        if (behind || blind || shown > 0) setTimeout(() => caughtUp(socket))
      },
      close(socket) {
        const { data } = socket
        const room = rooms.get(data.session)
        if (room?.delete(socket) !== true) return
        if (room.size === 0) rooms.delete(data.session)
        lift(data)
        if (isWatcher(data)) options.watched(data.session)
      },
    },
    publish(session, message) {
      for (const socket of rooms.get(session) ?? [])
        if (message.t !== 'log' || !isWatcher(socket.data)) send(socket, message)
    },
    tell(session, message) {
      for (const socket of rooms.get(session) ?? []) {
        const own = socket.data.caller === null ? null : message(socket.data.caller)
        if (own !== null) send(socket, own)
      }
    },
    settings(session, settings) {
      const message = encodeSettings(settings)
      streams.set(session, { settings: message, kept: [], bytes: 0 })
      for (const socket of rooms.get(session) ?? [])
        if (socket.data.pictures && !socket.data.blind && !socket.data.behind) socket.sendBinary(message)
    },
    picture(session, picture) {
      const stream = streams.get(session)
      if (stream === undefined) return
      const message = encodePicture(picture)
      if (picture.key) Object.assign(stream, { kept: [], bytes: 0 })
      // Nobody can show a picture that needs one they never got.
      const whole = picture.key || stream.kept.length > 0
      if (whole) {
        stream.kept.push(message)
        // The smallest picture has its cost too.
        stream.bytes += Math.max(PICTURE_BYTES, message.length)
        if (stream.bytes > KEPT_BYTES) Object.assign(stream, { kept: [], bytes: 0 })
      }
      for (const socket of rooms.get(session) ?? []) {
        const { data } = socket
        if (!data.pictures || data.behind) continue
        if (data.blind) show(socket)
        else if (socket.getBufferedAmount() > data.shown + BLIND_BYTES) data.blind = true
        else socket.sendBinary(message)
      }
    },
    end(session, message) {
      streams.delete(session)
      for (const socket of rooms.get(session) ?? []) {
        socket.send(JSON.stringify(message))
        socket.close(1000)
      }
    },
    viewers: (session) => rooms.get(session)?.size ?? 0,
    watchers,
    tick() {
      for (const [session, room] of rooms)
        for (const socket of room) {
          const { data } = socket
          const { caller } = data
          const drives = caller?.kind === 'view' && options.drives(session, caller.view.id)
          if (caller === null || !options.good(caller)) shut(socket, CLOSE.viewEnded, 'This has ended')
          else if (stuck(socket)) socket.terminate()
          else if (Math.abs(options.now() - data.pingedAt) >= (drives ? DRIVER_PING_MS : PING_MS)) {
            if (data.unanswered >= 2) socket.terminate()
            else {
              data.unanswered++
              data.pingedAt = options.now()
              socket.ping()
              send(socket, { t: 'beat' })
            }
          } else caughtUp(socket)
        }
    },
  }
}
