import {
  createTorqNotifications,
  type NotificationPermission,
  type PushToken,
  type TorqNotifications,
  type TorqNotificationsNative,
  type TorqSocket,
} from '../../packages/nitro-ui-torq/src/notifications'
import type { NativeBridge } from './bridge'

/** What the phone's operating system would answer, set by the check that plays it. */
export interface PhoneScript {
  permission: NotificationPermission
  /** The permission the person gives when asked. */
  grant: NotificationPermission
  /** What `registerForPush` answers: null is a build with no push provider. */
  token: PushToken | null
}

/**
 * The notification half of a phone: the real `notifications.ts` that ships in both SDKs, over the real Swift or Kotlin
 * store (through the bridge, which keeps the install id and the install secret on disk), a real `fetch` and a real
 * WebSocket. Only the operating system's side is scripted: the permission, the push token and the timers.
 */
export interface PhoneNotifications {
  core: TorqNotifications
  script: PhoneScript
  /** Every request the code made, `METHOD /path -> status`, so a failed check can say why. */
  readonly requests: string[]
  /** Timers the code set and nobody fired yet: the inbox's polling and reconnect timers wait here, not on the clock. */
  readonly timers: Array<{ ms: number; run: () => void }>
  /** Sockets the code opened, with the frames each got. */
  readonly sockets: Array<{ url: string; frames: Array<Record<string, unknown>>; open: boolean }>
  /** Runs the waiting timer set for `ms`, if there is one. Returns whether one ran. */
  fire(ms: number): boolean
  /** A push token arriving from the operating system (the first one, or a new one). */
  tokenArrived(token: PushToken): void
  dispose(): void
}

export function phoneNotifications(
  bridge: NativeBridge,
  options: { framework: 'nitro-ui' | 'react-native'; script?: Partial<PhoneScript> },
): PhoneNotifications {
  const script: PhoneScript = { permission: 'undetermined', grant: 'granted', token: null, ...options.script }
  const tokenListeners = new Set<(json: string) => void>()
  const requests: string[] = []
  const timers: PhoneNotifications['timers'] = []
  const sockets: PhoneNotifications['sockets'] = []

  const native: TorqNotificationsNative = {
    getState: () => bridge.call('getState') as string,
    notificationPermission: () => script.permission,
    requestNotificationPermission: async () => {
      script.permission = script.grant
      return script.permission
    },
    registerForPush: async () => (script.token === null ? '' : JSON.stringify(script.token)),
    addOnPushTokenListener(callback) {
      tokenListeners.add(callback)
      return () => tokenListeners.delete(callback)
    },
    setInstallSecret: (secret) => void bridge.call('setInstallSecret', { secret }),
    resetInstallId: () => bridge.call('resetInstallId') as string,
    addOnPushReceivedListener: () => () => {},
    addOnPushOpenedListener: () => () => {},
  }

  const core = createTorqNotifications({
    native,
    sdkVersion: '0.5.1',
    framework: options.framework,
    fetch: async (url, init) => {
      const path = new URL(url).pathname
      try {
        const response = await fetch(url, init)
        requests.push(`${init.method} ${path} -> ${response.status}`)
        return response
      } catch (error) {
        requests.push(`${init.method} ${path} -> ${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    },
    createSocket: (url) => {
      const record = { url, frames: [] as Array<Record<string, unknown>>, open: false }
      sockets.push(record)
      const socket = new WebSocket(url)
      let ended = false
      const facade: TorqSocket = {
        onopen: null,
        onmessage: null,
        onclose: null,
        close() {
          ended = true
          record.open = false
          try {
            socket.close()
          } catch {}
        },
      }
      socket.onopen = () => {
        record.open = true
        if (!ended) facade.onopen?.()
      }
      socket.onmessage = (event) => {
        if (typeof event.data !== 'string') return
        try {
          record.frames.push(JSON.parse(event.data) as Record<string, unknown>)
        } catch {}
        if (!ended) facade.onmessage?.(event.data)
      }
      const end = () => {
        record.open = false
        if (ended) return
        ended = true
        facade.onclose?.()
      }
      socket.onerror = end
      socket.onclose = end
      return facade
    },
    openUrl: () => {},
    setTimer: (run, ms) => {
      const entry = { ms, run }
      timers.push(entry)
      return entry
    },
    clearTimer: (handle) => {
      const at = timers.indexOf(handle as (typeof timers)[number])
      if (at >= 0) timers.splice(at, 1)
    },
    locale: () => 'en-GB',
    timezone: () => 'Europe/London',
  })

  return {
    core,
    script,
    requests,
    timers,
    sockets,
    fire(ms) {
      const at = timers.findIndex((timer) => timer.ms === ms)
      if (at < 0) return false
      const [timer] = timers.splice(at, 1)
      timer?.run()
      return true
    },
    tokenArrived(token) {
      script.token = token
      for (const listener of [...tokenListeners]) listener(JSON.stringify(token))
    },
    dispose() {
      core.dispose()
      for (const socket of sockets) socket.open = false
    },
  }
}
