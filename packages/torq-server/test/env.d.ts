import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import type { Env as WorkerEnv } from "../src/env";

declare global {
  // Types `env` from "cloudflare:workers" for the tests.
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** A second D1 database that only migrations.test.ts touches. */
      DB_UPGRADE: D1Database;
    }
  }
}
