import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO = resolve(import.meta.dir, "../..");
export const E2E = resolve(import.meta.dir, "..");
export const WORK = resolve(process.env.TORQ_E2E_WORK ?? join(tmpdir(), "torq-e2e"));
export const LOGS = join(WORK, "logs");
export const WRANGLER = join(REPO, "packages/torq-server/node_modules/.bin/wrangler");
export const CLI_BIN = join(REPO, "packages/torq-cli/dist/bin.js");
