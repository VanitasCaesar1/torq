export interface Env {
  DB: D1Database;
  BUNDLES: R2Bucket;
  TORQ_ADMIN_TOKEN: string;
}

/** What the console Worker is bound to: the same database and bucket, plus its own secret, the device Worker and its files. */
export interface ConsoleEnv extends Env {
  /** 32 random bytes that `torq deploy` creates once. Nothing reads it yet; sign-in will. */
  TORQ_AUTH_SECRET: string;
  /** The device Worker. A Worker cannot fetch another Worker on its own zone by URL, so the console calls this binding. */
  DEVICE: Fetcher;
  /** The console's static files (the `assets` folder). */
  ASSETS: Fetcher;
}

declare global {
  /** Replaced by `build.ts` (and by the test config) with the package version string. */
  const __TORQ_VERSION__: string;
  /** Replaced by `build.ts` (and by the test config) with the highest migration number in the package. */
  const __TORQ_SCHEMA__: number;
}
