import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import type { ConsoleEnv } from "../src/env";

declare global {
  // Types `env` from "cloudflare:workers" for the tests.
  namespace Cloudflare {
    // The device project has no TORQ_AUTH_SECRET, DEVICE or ASSETS; only test/console*.test.ts runs with them.
    interface Env extends ConsoleEnv {
      TEST_MIGRATIONS: D1Migration[];
      /** A second D1 database that only migrations.test.ts touches. */
      DB_UPGRADE: D1Database;
    }
  }
}
