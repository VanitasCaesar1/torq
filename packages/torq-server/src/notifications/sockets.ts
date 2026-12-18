// Live inbox updates (notifications.md, section 6): tickets, the WebSocket handlers Bun.serve runs, and the frames sent
// to the sockets a recipient has open.
//
// A device asks for a ticket with its install secret (and its user token when it is signed in), then opens
// `GET /v1/notify/inbox/socket?ticket=…`. The ticket is the only credential in that URL: it is random, single use, kept
// in memory and good for 60 seconds, so a user token never reaches a URL or a log. A socket belongs to the recipient
// its ticket named. When the install is signed in as someone else or signed out, `revalidate` closes its sockets.
//
// Every open socket is subscribed to its recipient's topic, so a frame is one `server.publish`. The server sends its own
// `ping` frame every 30 seconds: Bun's own pings come only near the idle timeout, and the frames keep a reverse proxy
// from closing a quiet socket. The caps (5 sockets per recipient, 2,000 in all) are checked when a ticket is asked for
// and again at the upgrade, because tickets can be asked for before any socket opens.
import type { Database } from 'bun:sqlite'
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun'
import type { NotifyInboxItem, NotifyInboxSet } from 'torq-protocol'
import { toBase64Url } from '../encoding'
import { NotifyHttpError, notifyError } from './errors'

export const SOCKET_PATH = '/v1/notify/inbox/socket'
/** How long a ticket opens a socket. */
export const TICKET_TTL_MS = 60_000
export const MAX_SOCKETS_PER_RECIPIENT = 5
export const MAX_SOCKETS = 2000
/** What a refused ticket tells the SDK to wait before asking again. */
export const RETRY_AFTER_SECONDS = 60
export const PING_INTERVAL_MS = 30_000
/** Bun's idle timeout of a socket, in seconds. The HTTP idle timeout stays 30. */
export const IDLE_TIMEOUT_SECONDS = 120
/** Clients send nothing the server reads; a frame this large is a mistake or an attack. */
const MAX_CLIENT_FRAME_BYTES = 1024
/** The close code of a socket whose install now belongs to another recipient. Codes 4000 to 4999 are the app's. */
const CLOSE_REBOUND = 4001

/** What the socket route knows about a socket from its ticket. */
export interface SocketData {
  appId: string
  recipient: string
  installId: string
}

export type Frame =
  | { type: 'message'; item: NotifyInboxItem }
  /** `ids` is null when the change was for every message (`all: true`). `unread` is the count after the change. */
  | { type: 'status'; ids: string[] | null; set: NotifyInboxSet; unread: number }
  | { type: 'ping' }

export interface SocketOptions {
  idleTimeoutSeconds?: number
  pingIntervalMs?: number
  /** Unix milliseconds. A test moves it to age a ticket. */
  now?: () => number
}

interface Ticket extends SocketData {
  expires: number
}

export interface Sockets {
  /** The handlers for `Bun.serve`'s `websocket` option. */
  handlers: WebSocketHandler<SocketData>
  /** Called once with the running server; frames and pings go out through it. */
  attach(server: Server<SocketData>): void
  /** A ticket for a recipient's install, or `429` past a cap. */
  issueTicket(ids: { appId: string; installId: string }, recipient: string): { ticket: string; expiresAt: string }
  /** The fetch handler's half of the route: checks the ticket and upgrades the original request. */
  upgrade(request: Request, server: Server<SocketData>): Response | undefined
  /** Sends a frame to every socket the recipient has open. A no-op before `attach` and after `closeAll`. */
  publish(appId: string, recipient: string, frame: Frame): void
  /** Closes the install's sockets that no longer belong to its recipient, and drops its tickets for another one. */
  revalidate(appId: string, installId: string): void
  /** Open sockets, in all and for one recipient. */
  count(appId?: string, recipient?: string): number
  /** Refuses new sockets, stops the pings and closes every socket. */
  closeAll(): void
}

const topicOf = (appId: string, recipient: string) => `inbox:${appId}:${recipient}`

export function createSockets(db: Database, options: SocketOptions = {}): Sockets {
  const now = options.now ?? Date.now
  const tickets = new Map<string, Ticket>()
  const open = new Set<ServerWebSocket<SocketData>>()
  const perTopic = new Map<string, number>()
  let server: Server<SocketData> | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let closed = false

  /** The recipient an install has now: its user's, or its own. Null when the install is gone. */
  function recipientNow(appId: string, installId: string): string | null {
    const row = db
      .query('SELECT user_id FROM notify_installs WHERE install_id = ? AND app_id = ?')
      .get(installId, appId) as { user_id: string | null } | null
    if (!row) return null
    return row.user_id === null ? `i:${installId}` : `u:${row.user_id}`
  }

  /** Tickets are made in order and last the same time, so the expired ones are at the front. */
  function sweep(at: number): void {
    for (const [ticket, entry] of tickets) {
      if (entry.expires > at) break
      tickets.delete(ticket)
    }
  }

  function overCap(appId: string, recipient: string): boolean {
    return open.size >= MAX_SOCKETS || (perTopic.get(topicOf(appId, recipient)) ?? 0) >= MAX_SOCKETS_PER_RECIPIENT
  }

  const refused = () =>
    new NotifyHttpError(
      'rate_limited',
      'too many open sockets; poll the inbox and ask again later',
      {},
      { 'retry-after': String(RETRY_AFTER_SECONDS) },
    )

  const sockets: Sockets = {
    handlers: {
      maxPayloadLength: MAX_CLIENT_FRAME_BYTES,
      idleTimeout: options.idleTimeoutSeconds ?? IDLE_TIMEOUT_SECONDS,
      // The pings are the server's own frames, below.
      sendPings: false,
      perMessageDeflate: false,
      open(ws) {
        open.add(ws)
        const topic = topicOf(ws.data.appId, ws.data.recipient)
        perTopic.set(topic, (perTopic.get(topic) ?? 0) + 1)
        ws.subscribe(topic)
      },
      // The client sends nothing the server needs.
      message() {},
      close(ws) {
        if (!open.delete(ws)) return
        const topic = topicOf(ws.data.appId, ws.data.recipient)
        const left = (perTopic.get(topic) ?? 1) - 1
        if (left <= 0) perTopic.delete(topic)
        else perTopic.set(topic, left)
      },
    },

    attach(running) {
      server = running
      const ping = JSON.stringify({ type: 'ping' } satisfies Frame)
      timer = setInterval(() => {
        for (const ws of open) ws.send(ping, false)
      }, options.pingIntervalMs ?? PING_INTERVAL_MS)
      timer.unref()
    },

    issueTicket(ids, recipient) {
      const at = now()
      sweep(at)
      if (closed || overCap(ids.appId, recipient)) throw refused()
      const ticket = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
      const expires = at + TICKET_TTL_MS
      tickets.set(ticket, { appId: ids.appId, installId: ids.installId, recipient, expires })
      return { ticket, expiresAt: new Date(expires).toISOString() }
    },

    upgrade(request, running) {
      if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return notifyError('invalid_request', 'this route opens a WebSocket')
      }
      const at = now()
      sweep(at)
      const given = new URL(request.url).searchParams.get('ticket') ?? ''
      const entry = tickets.get(given)
      // Single use: the ticket is gone whether or not the upgrade goes on.
      tickets.delete(given)
      if (!entry || entry.expires <= at) return notifyError('ticket', 'the ticket is missing, used or expired')
      // The install may have signed out or in as another user since it asked.
      if (recipientNow(entry.appId, entry.installId) !== entry.recipient) {
        return notifyError('ticket', 'the ticket is missing, used or expired')
      }
      if (closed) return notifyError('rate_limited', 'the server is stopping', { 'retry-after': '5' })
      if (overCap(entry.appId, entry.recipient)) {
        return notifyError('rate_limited', refused().message, { 'retry-after': String(RETRY_AFTER_SECONDS) })
      }
      const data: SocketData = { appId: entry.appId, recipient: entry.recipient, installId: entry.installId }
      return running.upgrade(request, { data }) ? undefined : notifyError('invalid_request', 'the upgrade failed')
    },

    publish(appId, recipient, frame) {
      if (!server || closed) return
      server.publish(topicOf(appId, recipient), JSON.stringify(frame), false)
    },

    revalidate(appId, installId) {
      const current = recipientNow(appId, installId)
      for (const [ticket, entry] of tickets) {
        if (entry.appId === appId && entry.installId === installId && entry.recipient !== current) {
          tickets.delete(ticket)
        }
      }
      for (const ws of open) {
        if (ws.data.appId === appId && ws.data.installId === installId && ws.data.recipient !== current) {
          ws.close(CLOSE_REBOUND, 'rebound')
        }
      }
    },

    count(appId, recipient) {
      if (appId === undefined || recipient === undefined) return open.size
      return perTopic.get(topicOf(appId, recipient)) ?? 0
    },

    closeAll() {
      closed = true
      if (timer) clearInterval(timer)
      timer = null
      tickets.clear()
      for (const ws of open) ws.close(1001, 'going away')
    },
  }
  return sockets
}
