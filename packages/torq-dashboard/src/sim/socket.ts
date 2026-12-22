// The live connection: it opens again at once, then after 1, 2, 4 and every 5 seconds, until the gate says that it
// must not.
import type { PageMessage } from '../../../torq-cli/src/sim/host/protocol'
import { CLOSE } from './state'

export const RETRY_MS = [0, 1000, 2000, 4000, 5000] as const

/** A connection that says nothing for this long after it was asked for is given up. */
export const ATTEMPT_MS = 10_000

/**
 * Nothing for this long is a connection that broke silently. The gate sends a beat with every ping, which it looks at
 * once a second: every 15 to 16 seconds to one who watches, and every 5 to 6 to the person who drives, whose control it
 * gives away after 15. A still screen sends no pictures, so the beats are all there is to count on.
 */
export const SILENT_MS = 35_000
export const DRIVER_SILENT_MS = 12_000
/** A timer that came late, as in a hidden tab, lets the messages that waited behind it arrive first. */
export const GRACE_MS = 500

const FINAL: number[] = Object.values(CLOSE)

export interface Socketish {
  binaryType: string
  readyState: number
  send: (data: string) => void
  close: () => void
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
}

export interface LiveSocket {
  send: (message: PageMessage) => void
  /** Connects now, without waiting. One that has not said anything yet is replaced. */
  retry: () => void
  /** Whether the gate says that this page drives, which it sends a beat more often. */
  drives: (you: boolean) => void
  /** The connection broke without saying so, as when the network went. */
  drop: () => void
  stop: () => void
}

export function openSocket(options: {
  make: () => Socketish
  text: (message: string) => void
  binary: (data: ArrayBuffer) => void
  closed: (code: number, reason: string) => void
  schedule?: (run: () => void, ms: number) => () => void
}): LiveSocket {
  const schedule =
    options.schedule ??
    ((run: () => void, wait: number) => {
      const timer = setTimeout(run, wait)
      return () => clearTimeout(timer)
    })
  let socket: Socketish | null = null
  let tries = 0
  let cancel: (() => void) | null = null
  let stopped = false
  let talked = false
  let driver = false
  let limit: (() => void) | null = null

  function settle(): void {
    limit?.()
    limit = null
  }

  /** Waits for the next message, from now. */
  function listen(to: Socketish): void {
    settle()
    limit = schedule(
      () => {
        if (socket !== to) return
        limit = schedule(() => {
          if (socket === to) drop()
        }, GRACE_MS)
      },
      driver ? DRIVER_SILENT_MS : SILENT_MS,
    )
  }

  function connect(): void {
    settle()
    cancel?.()
    cancel = null
    if (stopped) return
    const next = options.make()
    socket = next
    talked = false
    driver = false
    limit = schedule(() => {
      if (socket === next && !talked) drop()
    }, ATTEMPT_MS)
    next.binaryType = 'arraybuffer'
    next.onmessage = ({ data }) => {
      if (socket !== next) return
      // Only a gate that talks to us has taken us back.
      tries = 0
      talked = true
      listen(next)
      if (typeof data === 'string') options.text(data)
      else options.binary(data as ArrayBuffer)
    }
    next.onclose = ({ code, reason }) => {
      if (socket !== next) return
      lost(code, reason)
    }
  }

  function drop(): void {
    const old = socket
    if (old === null) return
    lost(1006, '')
    old.close()
  }

  function lost(code: number, reason: string): void {
    settle()
    socket = null
    options.closed(code, reason)
    if (stopped || FINAL.includes(code)) return
    const wait = RETRY_MS[Math.min(tries, RETRY_MS.length - 1)] as number
    tries++
    cancel = schedule(connect, wait)
  }

  connect()
  return {
    send(message) {
      if (socket?.readyState === 1) socket.send(JSON.stringify(message))
    },
    retry() {
      tries = 0
      const old = socket
      if (old !== null && talked) return
      socket = null
      old?.close()
      connect()
    },
    drives(you) {
      driver = you
      if (socket !== null && talked) listen(socket)
    },
    drop,
    stop() {
      stopped = true
      cancel?.()
      settle()
      socket?.close()
      socket = null
    },
  }
}
