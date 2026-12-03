export interface Env {
  DB: D1Database;
  BUNDLES: R2Bucket;
  TORQ_ADMIN_TOKEN: string;
}

declare global {
  /** Replaced by `build.ts` (and by the test config) with the package version string. */
  const __TORQ_VERSION__: string;
}
