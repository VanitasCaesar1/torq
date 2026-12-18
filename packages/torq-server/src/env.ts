import type { LaunchRequest } from 'torq-protocol'
import type { KeyEnv } from './server-key'

export interface Env {
  DB: D1Database
  BUNDLES: R2Bucket
  TORQ_ADMIN_TOKEN: string
}

/**
 * What the device Worker is bound to: the shared bindings, the three limits on the feedback routes, and the optional server
 * key secrets (`TORQ_SERVER_KEY_A`, `_B` and `_CURRENT`) that only it holds on Cloudflare.
 */
export interface DeviceEnv extends Env, KeyEnv {
  /** "docker" only under the Docker entry (`bun.ts`), which sets it. Absent on Cloudflare. `GET /v1/health` reports it as `target`. */
  TORQ_TARGET?: 'docker'
  /** "1" while the server is moving to Docker (`moving.ts`): it serves only health and bundles. Set as a Worker variable. */
  TORQ_MOVING?: '1'
  /** 5 requests per 60 seconds per install id on `POST /v1/feedback`. Namespace 1002 in `wrangler-config.ts`. */
  FEEDBACK_INSTALL_LIMIT: RateLimit
  /** 10 requests per 60 seconds per IP on `POST /v1/feedback`. Namespace 1003. */
  FEEDBACK_IP_LIMIT: RateLimit
  /** 30 requests per 60 seconds per IP on `GET /v1/feedback/replies`. Namespace 1004. */
  REPLIES_LIMIT: RateLimit
  /** 20 launch requests with error frames per 60 seconds per IP (IPv6: per /64). Namespace 1005. */
  ERRORS_IP_LIMIT: RateLimit
  /** Docker only: told of every launch that was answered 200, with no I/O. Absent on Cloudflare. */
  NOTIFY_LAUNCH?: (launch: LaunchRequest) => void
}

/**
 * What the console Worker is bound to: the same database and bucket, plus its own secret, the device Worker and its files.
 * The key secrets are set only under the Docker entry, where the one process answers health and runs the checks.
 */
export interface ConsoleEnv extends Env, KeyEnv {
  /** 32 random bytes that `torq deploy` creates once. It signs the session cache cookie. */
  TORQ_AUTH_SECRET: string
  /** The device Worker. A Worker cannot fetch another Worker on its own zone by URL, so the console calls this binding. Missing on Docker, where one process serves both. */
  DEVICE?: Fetcher
  /** "docker" only under the Docker entry (`bun.ts`), which sets it. Absent on Cloudflare. `GET /v1/dash/me` reports it as `deployment.target`. */
  TORQ_TARGET?: 'docker'
  /** "1" while the server is moving to Docker (`moving.ts`): the Worker serves only health, and its cron does nothing. */
  TORQ_MOVING?: '1'
  /** The console's static files (the `assets` folder). */
  ASSETS: Fetcher
  /** 30 requests per 60 seconds per IP and route on `/v1/auth/*`. Namespace 1001 in `wrangler-config.ts`. */
  AUTH_LIMIT: RateLimit
  /** "1" only on a local test server. With the host `localhost` it drops the cookies' `Secure` flag and `__Host-` prefix. */
  TORQ_DEV?: string
  /** Optional. `torq console email` stores it; without it email targets fail with `no_resend_key`. Only the send step and Send test read it, and nothing returns or logs it. */
  RESEND_API_KEY?: string
  /** Docker only: the `fetch` that sends alerts, which refuses private addresses. On Cloudflare it is absent and the global `fetch` is used. */
  ALERT_FETCH?: typeof fetch
  /** Docker only, and only when the server holds a valid `TORQ_SECRETS_KEY`: the server runs notifications. */
  NOTIFY_ENABLED?: true
}

declare global {
  /** Replaced by `build.ts` (and by the test config) with the package version string. */
  const __TORQ_VERSION__: string
  /** Replaced by `build.ts` (and by the test config) with the highest migration number in the package. */
  const __TORQ_SCHEMA__: number
}
