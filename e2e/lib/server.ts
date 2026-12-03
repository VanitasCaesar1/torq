import { randomBytes } from "node:crypto";
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { LOGS, REPO, WORK, WRANGLER } from "./paths";
import { freePort, killTree, must, run, waitFor } from "./util";

export interface LocalServer {
  url: string;
  token: string;
  stop(): void;
}

/** Builds torq-server and torq-cli, so the test runs the artifacts that ship. */
export async function buildPackages(): Promise<void> {
  await must(["bun", "run", "build"], { cwd: join(REPO, "packages/torq-server"), log: join(LOGS, "build-server.log") });
  await must(["bun", "run", "build"], { cwd: join(REPO, "packages/torq-cli"), log: join(LOGS, "build-cli.log") });
}

/**
 * Starts the built worker with `wrangler dev --local`: local D1 with the real migration applied
 * and local R2, both persisted under the work directory. Nothing is deployed anywhere.
 */
export async function startServer(): Promise<LocalServer> {
  const dir = join(WORK, "server");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await cp(join(REPO, "packages/torq-server/dist/worker.js"), join(dir, "worker.js"));
  await cp(join(REPO, "packages/torq-server/migrations"), join(dir, "migrations"), { recursive: true });
  // The same config `torq deploy` writes, with a placeholder database id for the local database.
  await Bun.write(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "torq-e2e",
      main: "worker.js",
      compatibility_date: "2026-11-01",
      d1_databases: [{ binding: "DB", database_name: "torq-e2e", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: "migrations" }],
      r2_buckets: [{ binding: "BUNDLES", bucket_name: "torq-e2e-bundles" }],
    }),
  );
  const persist = join(dir, "state");
  const env = { WRANGLER_SEND_METRICS: "false", WRANGLER_LOG_PATH: join(LOGS, "wrangler-logs"), CI: "1", NO_COLOR: "1" };
  await must([WRANGLER, "d1", "migrations", "apply", "DB", "--local", "--persist-to", persist], {
    cwd: dir,
    env,
    log: join(LOGS, "wrangler-migrate.log"),
  });

  const token = randomBytes(24).toString("hex");
  const port = await freePort();
  const inspector = await freePort();
  const logFile = Bun.file(join(LOGS, "wrangler-dev.log"));
  await Bun.write(logFile, "");
  const child = Bun.spawn(
    [WRANGLER, "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector), "--persist-to", persist, "--var", `TORQ_ADMIN_TOKEN:${token}`],
    { cwd: dir, env: { ...process.env, ...env } as Record<string, string>, stdin: "ignore", stdout: Bun.file(join(LOGS, "wrangler-dev.log")), stderr: Bun.file(join(LOGS, "wrangler-dev.err.log")) },
  );
  const url = `http://127.0.0.1:${port}`;
  const server: LocalServer = { url, token, stop: () => killTree(child.pid) };
  try {
    await waitFor("wrangler dev to answer /v1/health", async () => (await fetch(`${url}/v1/health`)).ok, 120_000, 500);
  } catch (error) {
    server.stop();
    throw error;
  }
  return server;
}

/** True when `git` and the platform tools needed for the device part exist. */
export async function have(cmd: string[]): Promise<boolean> {
  try {
    return (await run(cmd)).code === 0;
  } catch {
    return false;
  }
}
