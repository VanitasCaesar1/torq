import type { TorqSocket } from './notifications'

// The inbox's WebSocket on NitroUI: `nitro-networking`'s `WebSocket` hybrid class, reached through NitroUI's class
// registry as `nitroProxy()` reaches the others, so Torq imports no NitroUI package. React Native uses its global one.

interface ListenerSubscription {
  remove(): void
}

/** The part of `nitro-networking`'s `WebSocket` the inbox uses. */
export interface NitroWebSocket {
  close(): void
  addOnOpenedListener(listener: () => void): ListenerSubscription
  addOnMessageReceivedListener(listener: (data: string | ArrayBuffer) => void): ListenerSubscription
  addOnClosedListener(listener: () => void): ListenerSubscription
  addOnErrorListener(listener: (error: Error) => void): ListenerSubscription
}

export const WEB_SOCKET_CLASS = 'networking.WebSocket'

interface Registry {
  hasHybridClass(key: string): boolean
  getHybridClass(key: string): any
}

/** True when this NitroUI has the WebSocket class. Without it the inbox polls. */
export function hasNitroSocket(registry: Registry): boolean {
  return registry.hasHybridClass(WEB_SOCKET_CLASS)
}

/**
 * Opens a socket and shows it as the `TorqSocket` the inbox expects: text frames to `onmessage`, any close or error
 * to `onclose` (once). The server sends text only; a binary frame is dropped.
 */
export function createNitroSocket(url: string, registry: Registry): TorqSocket {
  const Socket = registry.getHybridClass(WEB_SOCKET_CLASS)
  const socket: NitroWebSocket = new Socket(url)
  const subscriptions: ListenerSubscription[] = []
  let closed = false
  const facade: TorqSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    close() {
      if (closed) return
      closed = true
      release()
      socket.close()
    },
  }
  function release(): void {
    for (const subscription of subscriptions.splice(0)) subscription.remove()
  }
  function ended(): void {
    if (closed) return
    closed = true
    release()
    facade.onclose?.()
  }
  subscriptions.push(
    socket.addOnOpenedListener(() => {
      if (!closed) facade.onopen?.()
    }),
    socket.addOnMessageReceivedListener((data) => {
      if (!closed && typeof data === 'string') facade.onmessage?.(data)
    }),
    // A failure is followed by a closed event; either ends the socket and the inbox asks for a new ticket.
    socket.addOnErrorListener(ended),
    socket.addOnClosedListener(ended),
  )
  return facade
}
