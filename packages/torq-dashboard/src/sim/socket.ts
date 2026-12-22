// The live connection: it opens again at once, then after 1, 2, 4 and every 5 seconds, until the gate says that it
// must not.
import type { PageMessage } from '../../../torq-cli/src/sim/host/protocol'
import { CLOSE } from './state'

export const RETRY_MS = [0, 1000, 2000, 4000, 5000] as const

/** A connection that says nothing for this long after it was asked for is given up. */
export const ATTEMPT_MS = 10_000

/** The gate says something every 20 seconds at least. Nothing in this long is a connection that broke silently. */
export const SILENT_MS = 30_000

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
  let heard = false
  let limit: (() => void) | null = null

  function settle(): void {
    limit?.()
    limit = null
  }

  /** Looks every 30 seconds whether anything came since the last look. */
  function listen(to: Socketish): void {
    heard = false
    limit = schedule(() => {
      if (socket !== to) return
      if (heard) listen(to)
      else drop()
    }, SILENT_MS)
  }

  function connect(): void {
    settle()
    cancel?.()
    cancel = null
    if (stopped) return
    const next = options.make()
    socket = next
    talked = false
    limit = schedule(() => {
      if (socket === next && !talked) drop()
    }, ATTEMPT_MS)
    next.binaryType = 'arraybuffer'
    next.onmessage = ({ data }) => {
      if (socket !== next) return
      // Only a gate that talks to us has taken us back.
      tries = 0
      heard = true
      if (!talked) {
        talked = true
        settle()
        listen(next)
      }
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
