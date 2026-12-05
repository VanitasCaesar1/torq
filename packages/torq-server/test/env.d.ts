import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import type { ConsoleEnv, DeviceEnv } from "../src/env";

declare global {
  // Types `env` from "cloudflare:workers" for the tests.
  namespace Cloudflare {
    // The device project has no TORQ_AUTH_SECRET, DEVICE or ASSETS; only test/console*.test.ts runs with them.
    interface Env extends ConsoleEnv, Pick<DeviceEnv, "FEEDBACK_INSTALL_LIMIT" | "FEEDBACK_IP_LIMIT" | "REPLIES_LIMIT"> {
      TEST_MIGRATIONS: D1Migration[];
      /** A second D1 database that only migrations.test.ts touches. */
      DB_UPGRADE: D1Database;
      /** A device Worker that answers /v1/health as v4.1 did, with no `schema` (console project only). */
      DEVICE_OLD: Fetcher;
      /** The sink Worker that records the console project's outbound fetches (console project only). */
      SINK: Fetcher;
    }
  }
}
