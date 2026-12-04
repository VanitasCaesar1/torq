import type { ConsoleEnv } from './env'

/**
 * True only on a local test server: `TORQ_DEV=1` and a request for the host `localhost`. `wrangler-config.ts` never
 * sets the variable for a deploy, so a deployed console never takes this path.
 */
export function isDevRequest(env: Pick<ConsoleEnv, 'TORQ_DEV'>, request: Request): boolean {
  return env.TORQ_DEV === '1' && new URL(request.url).hostname === 'localhost'
}

/**
 * The time a request is handled at. Browser tests send `x-torq-now` (an ISO 8601 time) to fix the clock; the header
 * is honoured only on a dev request and is ignored everywhere else.
 */
export function requestNow(env: Pick<ConsoleEnv, 'TORQ_DEV'>, request: Request): Date {
  if (isDevRequest(env, request)) {
    const header = request.headers.get('x-torq-now')
    if (header) {
      const fixed = new Date(header)
      if (!Number.isNaN(fixed.getTime())) return fixed
    }
  }
  return new Date()
}
