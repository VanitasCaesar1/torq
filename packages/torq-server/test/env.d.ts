import type { TestEnv } from "./target-types";

declare global {
  // Types `env` from "cloudflare:workers" for the tests. The device project has no TORQ_AUTH_SECRET, DEVICE or ASSETS and
  // the console project has no DB_UPGRADE; the types are the union, as on the Bun target.
  namespace Cloudflare {
    interface Env extends TestEnv {}
  }
}
