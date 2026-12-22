// `GET /v1/sessions/:id/live` for a token: the session, its tape and its log as they happen (docs/designs/sim-host.md,
// "The live connection"). A token only reads. A viewer that does not read is sent nothing until it has caught up, and
// then everything again from `hello`, so it costs the gate no more memory than one that reads.
import type { ServerWebSocket, WebSocketHandler } from 'bun'
import type { LiveMessage } from '../protocol'

export interface LiveData {
  session: string
  token: number
  behind: boolean
  /** Pings in a row without an answer. */
  unanswered: number
  pingedAt: number
  /** When the messages came that a token may not send. */
  dropped: number[]
}

export interface Live {
  data: (session: string, token: number) => LiveData
  handlers: WebSocketHandler<LiveData>
  publish: (session: string, message: LiveMessage) => void
  /** Sends the last message of a session to everyone, and closes. */
  end: (session: string, message: LiveMessage) => void
  viewers: (session: string) => number
  tick: () => void
}

/** Past this much waiting, a viewer is behind. */
const BEHIND_BYTES = 512 * 1024
const PING_MS = 15_000
const DROPPED_LIMIT = 20

export function openLive(options: {
  now: () => number
  /** Whether the token is still neither revoked nor expired. */
  good: (token: number) => boolean
  /** The first message of a connection, and whether the session is over. */
  hello: (session: string) => Extract<LiveMessage, { t: 'hello' }> | null
}): Live {
  const rooms = new Map<string, Set<ServerWebSocket<LiveData>>>()

  function greet(socket: ServerWebSocket<LiveData>): void {
    const hello = options.hello(socket.data.session)
    if (hello === null) return socket.close(4404, 'No such session')
    socket.send(JSON.stringify(hello))
    if (hello.session.state === 'ended') socket.close(1000)
  }

  // Looked at on each tick. In Bun 1.4, what `send` queues inside its `drain` handler can stay in the buffer.
  function caughtUp(socket: ServerWebSocket<LiveData>): void {
    if (!socket.data.behind || socket.getBufferedAmount() > 0) return
    socket.data.behind = false
    greet(socket)
  }

  return {
    data: (session, token) => ({
      session,
      token,
      behind: false,
      unanswered: 0,
      pingedAt: options.now(),
      dropped: [],
    }),
    handlers: {
      // What a token sends is dropped, so little is taken in at all.
      maxPayloadLength: 64 * 1024,
      sendPings: false,
      open(socket) {
        const room = rooms.get(socket.data.session) ?? new Set()
        rooms.set(socket.data.session, room.add(socket))
        greet(socket)
      },
      message(socket) {
        const at = options.now()
        socket.data.dropped = [...socket.data.dropped.filter((before) => at - before < 60_000), at]
        if (socket.data.dropped.length >= DROPPED_LIMIT) socket.close(1008, 'A token only reads')
      },
      pong(socket) {
        socket.data.unanswered = 0
      },
      close(socket) {
        const room = rooms.get(socket.data.session)
        room?.delete(socket)
        if (room?.size === 0) rooms.delete(socket.data.session)
      },
    },
    publish(session, message) {
      const text = JSON.stringify(message)
      for (const socket of rooms.get(session) ?? []) {
        if (socket.data.behind) continue
        if (socket.getBufferedAmount() > BEHIND_BYTES) socket.data.behind = true
        else socket.send(text)
      }
    },
    end(session, message) {
      for (const socket of rooms.get(session) ?? []) {
        socket.send(JSON.stringify(message))
        socket.close(1000)
      }
    },
    viewers: (session) => rooms.get(session)?.size ?? 0,
    tick() {
      for (const room of rooms.values())
        for (const socket of room) {
          if (!options.good(socket.data.token)) socket.close(4401, 'The token has ended')
          else if (options.now() - socket.data.pingedAt >= PING_MS) {
            if (socket.data.unanswered >= 2) socket.terminate()
            else {
              socket.data.unanswered++
              socket.data.pingedAt = options.now()
              socket.ping()
            }
          } else caughtUp(socket)
        }
    },
  }
}
