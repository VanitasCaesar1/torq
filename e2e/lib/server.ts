import { randomBytes } from "node:crypto";
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  COMPATIBILITY_DATE,
  consoleConfig,
  consoleWorkerName,
  deviceConfig,
} from "../../packages/torq-cli/src/wrangler-config";
import { LOGS, REPO, WORK, WRANGLER } from "./paths";
import { freePort, killTree, must, run, waitFor } from "./util";

export interface LocalServer {
  /** The one origin that reaches both Workers (see router-worker.ts). */
  url: string;
  /** The console Worker's URL. The harness's router serves both Workers from `url`, so this is the same origin. */
  consoleUrl: string;
  token: string;
  stop(): void;
}

/** Builds torq-server and torq-cli, so the test runs the artifacts that ship. */
export async function buildPackages(): Promise<void> {
  await must(["bun", "run", "build"], { cwd: join(REPO, "packages/torq-server"), log: join(LOGS, "build-server.log") });
  await must(["bun", "run", "build"], { cwd: join(REPO, "packages/torq-cli"), log: join(LOGS, "build-cli.log") });
}

export interface StartOptions {
  /**
   * A local browser-test server (`TORQ_DEV=1`): on the host `localhost` it drops the cookies' `Secure` flag and
   * `__Host-` prefix, so WebKit keeps them over http, and it honours `x-torq-now`. A deployed console never sets this.
   */
  dev?: boolean;
  /** A fixed port, for a browser-test runner that has to know the address before the server is up. */
  port?: number;
  /** A SQL file applied to the database after the migrations and before the Workers start. */
  seedSql?: string;
}

/**
 * Starts both built Workers with one `wrangler dev --local`: the same D1 database (with the real migrations applied)
 * and R2 bucket, persisted under the work directory, the console Worker's assets, and the DEVICE service binding.
 * Only the first config is served over HTTP, so that is a test-only router (`router-worker.ts`). Nothing is deployed.
 */
export async function startServer(options: StartOptions = {}): Promise<LocalServer> {
  const dir = join(WORK, "server");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await cp(join(REPO, "packages/torq-server/dist/worker.js"), join(dir, "worker.js"));
  await cp(join(REPO, "packages/torq-server/dist/console.js"), join(dir, "console.js"));
  await cp(join(REPO, "packages/torq-server/assets"), join(dir, "assets"), { recursive: true });
  await cp(join(REPO, "packages/torq-server/migrations"), join(dir, "migrations"), { recursive: true });
  await cp(join(import.meta.dir, "router-worker.ts"), join(dir, "router.ts"));

  const token = randomBytes(24).toString("hex");
  // The same configs `torq deploy` writes, with a placeholder database id for the local database. A local server has no
  // secret store, so both Workers' secrets are variables here.
  const input = {
    workerName: "torq-e2e",
    databaseName: "torq-e2e",
    databaseId: "00000000-0000-0000-0000-000000000000",
    bucketName: "torq-e2e-bundles",
  };
  const configs = {
    "router.jsonc": {
      name: "torq-e2e-router",
      main: "router.ts",
      compatibility_date: COMPATIBILITY_DATE,
      services: [
        { binding: "DEVICE", service: input.workerName },
        { binding: "CONSOLE", service: consoleWorkerName(input.workerName) },
      ],
    },
    "device.jsonc": { ...deviceConfig(input), vars: { TORQ_ADMIN_TOKEN: token } },
    "console.jsonc": {
      ...consoleConfig(input),
      vars: {
        TORQ_ADMIN_TOKEN: token,
        TORQ_AUTH_SECRET: randomBytes(32).toString("base64url"),
        ...(options.dev ? { TORQ_DEV: "1" } : {}),
      },
    },
  };
  for (const [name, config] of Object.entries(configs)) await Bun.write(join(dir, name), JSON.stringify(config));

  const persist = join(dir, "state");
  const env = {
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_LOG_PATH: join(LOGS, "wrangler-logs"),
    CI: "1",
    NO_COLOR: "1",
  };
  await must([WRANGLER, "d1", "migrations", "apply", "DB", "--local", "--persist-to", persist, "-c", "device.jsonc"], {
    cwd: dir,
    env,
    log: join(LOGS, "wrangler-migrate.log"),
  });

  if (options.seedSql) {
    await must(
      [
        WRANGLER,
        "d1",
        "execute",
        "DB",
        "--local",
        "--persist-to",
        persist,
        "-c",
        "device.jsonc",
        "--file",
        options.seedSql,
      ],
      {
        cwd: dir,
        env,
        log: join(LOGS, "wrangler-seed.log"),
      },
    );
  }

  const port = options.port ?? (await freePort());
  const inspector = await freePort();
  const logFile = Bun.file(join(LOGS, "wrangler-dev.log"));
  await Bun.write(logFile, "");
  const child = Bun.spawn(
    [
      WRANGLER,
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspector),
      "--persist-to",
      persist,
      "-c",
      "router.jsonc",
      "-c",
      "device.jsonc",
      "-c",
      "console.jsonc",
    ],
    {
      cwd: dir,
      env: { ...process.env, ...env } as Record<string, string>,
      stdin: "ignore",
      stdout: Bun.file(join(LOGS, "wrangler-dev.log")),
      stderr: Bun.file(join(LOGS, "wrangler-dev.err.log")),
    },
  );
  const url = `http://${options.dev ? "localhost" : "127.0.0.1"}:${port}`;
  const server: LocalServer = { url, consoleUrl: url, token, stop: () => killTree(child.pid) };
  try {
    await waitFor("wrangler dev to answer /v1/health", async () => (await fetch(`${url}/v1/health`)).ok, 120_000, 500);
    await waitFor(
      "the console Worker to answer",
      async () => (await fetch(`${url}/v1/health`, { headers: { "x-torq-worker": "console" } })).ok,
      60_000,
      500,
    );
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
