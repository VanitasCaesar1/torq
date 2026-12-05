export interface Env {
  DB: D1Database;
  BUNDLES: R2Bucket;
  TORQ_ADMIN_TOKEN: string;
}

/** What the console Worker is bound to: the same database and bucket, plus its own secret, the device Worker and its files. */
export interface ConsoleEnv extends Env {
  /** 32 random bytes that `torq deploy` creates once. It signs the session cache cookie. */
  TORQ_AUTH_SECRET: string;
  /** The device Worker. A Worker cannot fetch another Worker on its own zone by URL, so the console calls this binding. */
  DEVICE: Fetcher;
  /** The console's static files (the `assets` folder). */
  ASSETS: Fetcher;
  /** 30 requests per 60 seconds per IP and route on `/v1/auth/*`. Namespace 1001 in `wrangler-config.ts`. */
  AUTH_LIMIT: RateLimit;
  /** "1" only on a local test server. With the host `localhost` it drops the cookies' `Secure` flag and `__Host-` prefix. */
  TORQ_DEV?: string;
  /** Optional. `torq console email` stores it; without it email targets fail with `no_resend_key`. Only the send step and Send test read it, and nothing returns or logs it. */
  RESEND_API_KEY?: string;
}

declare global {
  /** Replaced by `build.ts` (and by the test config) with the package version string. */
  const __TORQ_VERSION__: string;
  /** Replaced by `build.ts` (and by the test config) with the highest migration number in the package. */
  const __TORQ_SCHEMA__: number;
}
