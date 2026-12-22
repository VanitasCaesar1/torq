// What the app told the local server during a check, read from the server's request log.
import type { LaunchEvent, LaunchRequest } from 'torq-protocol'
import type { Deciding } from './decide'

/** One request of the app, as `local-server.ts` logs it. Times are `Date.now()`. */
export interface LoggedRequest {
  at: number
  method: string
  path: string
  /** 0 until it was answered. */
  status: number
  /** Body bytes the app has taken so far. */
  bytes: number
  /** When the last of them went out, or the answer when it has no body. */
  lastAt: number
  /** The body of a `POST /v1/launch` that is JSON. The server judges it, not the check. */
  launch?: Partial<LaunchRequest>
}

const BUNDLES = '/v1/bundles/'

export const isLaunch = (request: LoggedRequest): boolean => request.path === '/v1/launch'

export const firstLaunchAt = (log: readonly LoggedRequest[]): number | null => log.find(isLaunch)?.at ?? null

/** The last request or downloaded byte, or null when there was none. */
export function lastActivityAt(log: readonly LoggedRequest[]): number | null {
  return log.reduce<number | null>((last, { at, lastAt }) => Math.max(last ?? 0, at, lastAt), null)
}

export const askedSince = (log: readonly LoggedRequest[], since: number): boolean =>
  log.some((request) => isLaunch(request) && request.at >= since)

/** Whether the file with this SHA-256 went out whole. A device may ask for it in parts. */
export const downloaded = (log: readonly LoggedRequest[], sha256: string, size: number): boolean =>
  log
    .filter((request) => request.path === `${BUNDLES}${sha256}` && (request.status === 200 || request.status === 206))
    .reduce((sum, request) => sum + request.bytes, 0) >= size

function* events(log: readonly LoggedRequest[]): Generator<LaunchEvent> {
  for (const request of log) {
    if (!Array.isArray(request.launch?.events)) continue
    for (const event of request.launch.events) if (event !== null && typeof event === 'object') yield event
  }
}

/** The first event that decides about release `id`. A device sends an event again until the server took it. */
export function decidingEvent(log: readonly LoggedRequest[], id: string): Deciding | null {
  for (const event of events(log)) {
    if (event.type === 'hook_not_run') return { type: 'hook_not_run' }
    if (event.updateId !== id) continue
    if (event.type === 'applied') return { type: 'applied' }
    if (event.type === 'failed') return { type: 'failed', reason: event.reason ?? '' }
  }
  return null
}

/** Whether the app's built-in code reported a JavaScript error. A warning about push set-up goes out as one too. */
export function embeddedJsError(log: readonly LoggedRequest[]): boolean {
  for (const event of events(log))
    if (event.type === 'js_error' && event.updateId === 'embedded' && event.reason !== 'push_conflict') return true
  return false
}
