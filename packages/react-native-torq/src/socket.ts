import type { TorqSocket } from './core/notifications'

/** The part of React Native's global `WebSocket` the inbox uses. */
export interface GlobalWebSocket {
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
  close(): void
}

/**
 * React Native's `WebSocket` as the `TorqSocket` the inbox expects: text frames to `onmessage`, any close or error to
 * `onclose` (once). The server sends text only; a binary frame is dropped.
 */
export function adaptWebSocket(create: (url: string) => GlobalWebSocket, url: string): TorqSocket {
  const socket = create(url)
  let ended = false
  const facade: TorqSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    close() {
      if (ended) return
      ended = true
      clear()
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    },
  }
  function clear(): void {
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null
  }
  function end(): void {
    if (ended) return
    ended = true
    clear()
    facade.onclose?.()
  }
  socket.onopen = () => {
    if (!ended) facade.onopen?.()
  }
  socket.onmessage = (event) => {
    if (!ended && typeof event.data === 'string') facade.onmessage?.(event.data)
  }
  socket.onerror = end
  socket.onclose = end
  return facade
}
