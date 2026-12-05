import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseCommand } from "../src/args";
import { runCli } from "../src/cli";
import { readTorqConfig, writeTorqConfig } from "../src/config";
import {
  androidManifestBlock,
  deployOptions,
  infoPlistBlock,
  runDeploy,
  type DeployDeps,
  type RunResult,
  type WranglerRunner,
} from "../src/commands/deploy";
import { runInit } from "../src/commands/init";
import { makeApp, makeContext } from "./helpers";

type Health = (url: string) => Response | Promise<Response>;

/** An app with `torq init` run, a fake bundled server (schema 2 unless told otherwise) and a fake /v1/health. */
async function setup(options: { migrations?: string[]; health?: Health } = {}) {
  const root = await makeApp({ name: "MyApp" });
  const base = makeContext(root);
  const fetched: string[] = [];
  const health: Health = options.health ?? (() => Promise.reject(new Error("no request expected")));
  const ctx = {
    ...base.ctx,
    fetch: (async (input: string | URL | Request) => {
      fetched.push(String(input));
      return health(String(input));
    }) as typeof fetch,
  };
  await runInit(ctx);
  const assets = join(root, "fake-server");
  await mkdir(join(assets, "migrations"), { recursive: true });
  await mkdir(join(assets, "assets"), { recursive: true });
  await Bun.write(join(assets, "worker.js"), "// worker");
  await Bun.write(join(assets, "console.js"), "// console");
  await Bun.write(join(assets, "assets/index.html"), "<p>console</p>");
  for (const name of options.migrations ?? ["0001_init.sql", "0002_next.sql"]) {
    await Bun.write(join(assets, "migrations", name), `-- ${name}`);
  }
  const server: DeployDeps["server"] = {
    workerFile: join(assets, "worker.js"),
    consoleFile: join(assets, "console.js"),
    assetsDir: join(assets, "assets"),
    migrationsDir: join(assets, "migrations"),
  };
  return { root, ctx, lines: base.lines, server, fetched };
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const healthOf = (body: unknown): Health => () => Response.json(body);

interface Call {
  args: string[];
  stdin?: string;
  cwd: string;
}

/** A fake wrangler that remembers its database and each Worker's secrets across calls, like an account does. */
function fakeWrangler(calls: Call[] = [], options: { domain?: boolean } = {}): WranglerRunner {
  let databases: { name: string; uuid: string }[] = [];
  const secrets = { device: new Set<string>(), console: new Set<string>() };
  return async (args, { cwd, stdin }) => {
    calls.push({ args, stdin, cwd });
    const isConsole = cwd.endsWith(".torq/console");
    const key = args.slice(0, 3).join(" ");
    if (key.startsWith("d1 list")) return ok(JSON.stringify(databases));
    if (key.startsWith("d1 create")) {
      databases = [{ name: "torq", uuid: "uuid-1" }];
      return ok();
    }
    if (key.startsWith("r2 bucket list")) return ok("name:           other\nname:           torq-bundles\n");
    if (args[0] === "deploy") {
      if (options.domain) return ok("Deployed\n  torq.example.com (custom domain)\n");
      return ok(`Deployed\n  https://${isConsole ? "torq-console" : "torq"}.someone.workers.dev\n`);
    }
    const names = isConsole ? secrets.console : secrets.device;
    if (args[0] === "secret" && args[1] === "list") {
      return ok(JSON.stringify([...names].map((name) => ({ name, type: "secret_text" }))));
    }
    if (args[0] === "secret" && args[1] === "put" && args[2]) names.add(args[2]);
    return ok();
  };
}

const rel = (root: string, cwd: string) => cwd.replace(`${root}/`, "");

test("deploy creates resources, deploys both Workers in order and prints both blocks", async () => {
  const { root, ctx, lines, server } = await setup();
  const calls: Call[] = [];
  await runDeploy(ctx, { run: fakeWrangler(calls), server });

  expect(calls.map((c) => `${rel(root, c.cwd)}: ${c.args.join(" ")}`)).toEqual([
    ".torq/server: whoami",
    ".torq/server: d1 list --json",
    ".torq/server: d1 create torq",
    ".torq/server: d1 list --json",
    ".torq/server: r2 bucket list",
    ".torq/server: d1 migrations apply DB --remote",
    ".torq/server: deploy",
    ".torq/console: deploy",
    ".torq/server: secret put TORQ_ADMIN_TOKEN",
    ".torq/console: secret put TORQ_ADMIN_TOKEN",
    ".torq/console: secret list --format json",
    ".torq/console: secret put TORQ_AUTH_SECRET",
  ]);
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(join(root, ".torq/admin-token")).mode & 0o777).toBe(0o600);
  const puts = calls.filter((c) => c.args[0] === "secret" && c.args[1] === "put");
  expect(puts.slice(0, 2).map((c) => c.stdin)).toEqual([token, token]);

  const device = JSON.parse(await Bun.file(join(root, ".torq/server/wrangler.jsonc")).text());
  expect(device).toEqual({
    name: "torq",
    main: "worker.js",
    compatibility_date: "2026-11-01",
    d1_databases: [{ binding: "DB", database_name: "torq", database_id: "uuid-1", migrations_dir: "migrations" }],
    r2_buckets: [{ binding: "BUNDLES", bucket_name: "torq-bundles" }],
    ratelimits: [
      { name: "FEEDBACK_INSTALL_LIMIT", namespace_id: "1002", simple: { limit: 5, period: 60 } },
      { name: "FEEDBACK_IP_LIMIT", namespace_id: "1003", simple: { limit: 10, period: 60 } },
      { name: "REPLIES_LIMIT", namespace_id: "1004", simple: { limit: 30, period: 60 } },
    ],
  });
  const consoleConfig = JSON.parse(await Bun.file(join(root, ".torq/console/wrangler.jsonc")).text());
  expect(consoleConfig).toMatchObject({
    name: "torq-console",
    main: "console.js",
    compatibility_flags: ["nodejs_compat"],
    d1_databases: [{ binding: "DB", database_id: "uuid-1" }],
    r2_buckets: [{ binding: "BUNDLES", bucket_name: "torq-bundles" }],
    services: [{ binding: "DEVICE", service: "torq" }],
    ratelimits: [{ name: "AUTH_LIMIT", namespace_id: "1001", simple: { limit: 30, period: 60 } }],
    assets: { directory: "assets", binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: ["/v1/*"] },
  });
  expect(await Bun.file(join(root, ".torq/server/worker.js")).text()).toBe("// worker");
  expect(await Bun.file(join(root, ".torq/server/migrations/0001_init.sql")).exists()).toBe(true);
  expect(await Bun.file(join(root, ".torq/server/migrations/0002_next.sql")).exists()).toBe(true);
  expect(await Bun.file(join(root, ".torq/console/console.js")).text()).toBe("// console");
  expect(await Bun.file(join(root, ".torq/console/assets/index.html")).text()).toBe("<p>console</p>");
  const written = await Bun.file(join(root, "torq.json")).json();
  expect(written.server).toBe("https://torq.someone.workers.dev");
  expect(written.console).toBe("https://torq-console.someone.workers.dev");

  const text = lines.join("\n");
  expect(text).toContain("Console: https://torq-console.someone.workers.dev");
  const publicKey = (await Bun.file(join(root, ".torq/public-key.txt")).text()).trim();
  expect(text).toContain("<key>Torq</key>");
  const backupKey = (await Bun.file(join(root, ".torq/backup-public-key.txt")).text()).trim();
  expect(backupKey).not.toBe(publicKey);
  expect(text).toContain(`<string>${publicKey}</string>`);
  expect(text).toContain(`<string>${backupKey}</string>`);
  expect(text).toContain('android:name="dev.torq.SERVER" android:value="https://torq.someone.workers.dev"');
  expect(text).toContain(`android:name="dev.torq.PUBLIC_KEYS" android:value="${publicKey},${backupKey}"`);
  expect(text).not.toContain("no backup public key");
});

test("deploy creates TORQ_AUTH_SECRET once and never prints or stores it or the admin token", async () => {
  const { root, ctx, lines, server } = await setup({ health: healthOf({ ok: true, version: "x", schema: 2 }) });
  const calls: Call[] = [];
  const run = fakeWrangler(calls);
  await runDeploy(ctx, { run, server });
  const authPuts = () => calls.filter((c) => c.args.join(" ") === "secret put TORQ_AUTH_SECRET");
  expect(authPuts()).toHaveLength(1);
  const authSecret = authPuts()[0]?.stdin ?? "";
  expect(authSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);

  // The second deploy finds the secret in `secret list` and leaves it alone, so sessions survive a redeploy.
  await runDeploy(ctx, { run, server });
  expect(authPuts()).toHaveLength(1);

  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  const output = lines.join("\n");
  for (const secret of [authSecret, token]) {
    expect(output).not.toContain(secret);
    expect(calls.some((c) => c.args.some((arg) => arg.includes(secret)))).toBe(false);
    expect(JSON.stringify(await Bun.file(join(root, "torq.json")).json())).not.toContain(secret);
    for (const dir of [".torq/server", ".torq/console"]) {
      for (const file of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
        if (file.isFile()) expect(readFileSync(join(file.parentPath, file.name), "utf8")).not.toContain(secret);
      }
    }
  }
});

test("deploy reuses existing resources and the existing admin token, and keeps console in torq.json", async () => {
  const { root, ctx, server } = await setup({ health: healthOf({ ok: true, version: "x", schema: 2 }) });
  await Bun.write(join(root, ".torq/admin-token"), "kept\n");
  // One fake account for both runs, so the second finds the database, bucket and secrets from the first.
  const calls: Call[] = [];
  const run = fakeWrangler(calls);
  await runDeploy(ctx, { run, server });
  const afterFirst = await Bun.file(join(root, "torq.json")).json();

  calls.length = 0;
  await runDeploy(ctx, { run, server });
  const keys = calls.map((c) => c.args.join(" "));
  expect(keys.some((c) => c.startsWith("d1 create") || c.startsWith("r2 bucket create"))).toBe(false);
  expect(keys).not.toContain("secret put TORQ_AUTH_SECRET");
  expect((await Bun.file(join(root, ".torq/admin-token")).text()).trim()).toBe("kept");
  expect(await Bun.file(join(root, "torq.json")).json()).toEqual(afterFirst);
  expect(afterFirst.console).toBe("https://torq-console.someone.workers.dev");
});

test("deploy explains how to enable R2", async () => {
  const { ctx, server } = await setup();
  const run: WranglerRunner = async (args) => {
    if (args[0] === "d1") return ok(JSON.stringify([{ name: "torq", uuid: "u" }]));
    if (args[0] === "r2") return { code: 1, stdout: "", stderr: "Please enable R2 through the Cloudflare Dashboard. [code: 10042]" };
    return ok();
  };
  await expect(runDeploy(ctx, { run, server })).rejects.toThrow(/R2 is not enabled.*dashboard/i);
});

test("deploy stops with the wrangler output on failure and when logged out", async () => {
  const { ctx, server } = await setup();
  const loggedOut: WranglerRunner = async () => ({ code: 1, stdout: "", stderr: "" });
  await expect(runDeploy(ctx, { run: loggedOut, server })).rejects.toThrow(/login/);
  const broken: WranglerRunner = async (args) =>
    args[0] === "whoami" ? ok() : { code: 1, stdout: "", stderr: "boom from wrangler" };
  await expect(runDeploy(ctx, { run: broken, server })).rejects.toThrow(/boom from wrangler/);
});

test("deploy stops when the console Worker fails to deploy, after the device Worker did", async () => {
  const { root, ctx, server } = await setup();
  const calls: Call[] = [];
  const inner = fakeWrangler(calls);
  const run: WranglerRunner = async (args, options) =>
    args[0] === "deploy" && options.cwd.endsWith(".torq/console") ? { code: 1, stdout: "", stderr: "console boom" } : inner(args, options);
  await expect(runDeploy(ctx, { run, server })).rejects.toThrow(/console boom/);
  expect(calls.filter((c) => c.args[0] === "deploy").map((c) => rel(root, c.cwd))).toEqual([".torq/server"]);
  // No server or console URL was saved for a half-finished deploy.
  expect((await Bun.file(join(root, "torq.json")).json()).server).toBeNull();
});

test("deploy refuses to replace a newer server, and --force allows it", async () => {
  const { root, ctx, server, fetched } = await setup({ health: healthOf({ ok: true, version: "9", schema: 3 }) });
  await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: "https://torq.someone.workers.dev/" });
  const calls: Call[] = [];
  await expect(runDeploy(ctx, { run: fakeWrangler(calls), server })).rejects.toThrow(
    /newer than this torq-cli \(its schema is 3, this CLI carries 2\).*Update torq-cli/,
  );
  expect(fetched).toEqual(["https://torq.someone.workers.dev/v1/health"]);
  expect(calls).toEqual([]);

  const { lines } = makeContext(root);
  await runDeploy({ ...ctx, out: (line) => lines.push(line) }, { run: fakeWrangler(calls), server }, { force: true });
  expect(calls.length).toBeGreaterThan(0);
  expect(fetched).toHaveLength(1);
  expect(lines.join("\n")).toContain("--force");
});

test("deploy allows an equal or older server, and counts a v4.1 server with no schema as 2", async () => {
  for (const [body, migrations, allowed] of [
    [{ ok: true, version: "x", schema: 2 }, ["0001_init.sql", "0002_next.sql"], true],
    [{ ok: true, version: "x", schema: 1 }, ["0001_init.sql", "0002_next.sql"], true],
    [{ ok: true, version: "x" }, ["0001_init.sql", "0002_next.sql"], true],
    [{ ok: true, version: "x" }, ["0001_init.sql"], false],
  ] as const) {
    const { root, ctx, server } = await setup({ migrations: [...migrations], health: healthOf(body) });
    await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: "https://torq.someone.workers.dev" });
    const result = runDeploy(ctx, { run: fakeWrangler(), server });
    if (allowed) await result;
    else await expect(result).rejects.toThrow(/newer than this torq-cli \(its schema is 2, this CLI carries 1\)/);
  }
});

test("deploy skips the version check on a first deploy", async () => {
  const { ctx, server, fetched } = await setup();
  await runDeploy(ctx, { run: fakeWrangler(), server });
  expect(fetched).toEqual([]);
});

test("deploy stops with the --force hint when the server cannot be checked", async () => {
  const unreachable: Health = () => Promise.reject(new Error("connect ECONNREFUSED"));
  const failing: Health = () => new Response("down", { status: 503 });
  const notJson: Health = () => new Response("<html>", { status: 200 });
  for (const health of [unreachable, failing, notJson]) {
    const { root, ctx, server } = await setup({ health });
    await writeTorqConfig(root, { ...(await readTorqConfig(root)), server: "https://torq.someone.workers.dev" });
    const calls: Call[] = [];
    await expect(runDeploy(ctx, { run: fakeWrangler(calls), server })).rejects.toThrow(
      /could not read https:\/\/torq\.someone\.workers\.dev\/v1\/health.*torq deploy --force/,
    );
    expect(calls).toEqual([]);
  }
});

test("deploy --domain routes both Workers, and saves and prints the custom domain", async () => {
  const { root, ctx, lines, server } = await setup();
  await runDeploy(ctx, { run: fakeWrangler([], { domain: true }), server }, { domain: "torq.example.com" });
  const device = JSON.parse(await Bun.file(join(root, ".torq/server/wrangler.jsonc")).text());
  const consoleConfig = JSON.parse(await Bun.file(join(root, ".torq/console/wrangler.jsonc")).text());
  expect(device.routes).toEqual([{ pattern: "torq.example.com", custom_domain: true }]);
  expect(consoleConfig.routes).toEqual([{ pattern: "console.torq.example.com", custom_domain: true }]);
  const written = await Bun.file(join(root, "torq.json")).json();
  expect(written.server).toBe("https://torq.example.com");
  expect(written.console).toBe("https://console.torq.example.com");
  const text = lines.join("\n");
  expect(text).toContain("Console: https://console.torq.example.com");
  expect(text).toContain("<string>https://torq.example.com</string>");
  expect(text).toContain('android:name="dev.torq.SERVER" android:value="https://torq.example.com"');
});

test("deploy options come from the command line", () => {
  const parse = (args: string[]) => deployOptions(parseCommand(["deploy", ...args]) as Parameters<typeof deployOptions>[0]);
  expect(parse([])).toEqual({ domain: undefined, force: false });
  expect(parse(["--domain", "Torq.Example.com", "--force"])).toEqual({ domain: "torq.example.com", force: true });
  expect(() => parse(["--domain", "https://torq.example.com"])).toThrow(/--domain must be a host name/);
});

test("torq.json keeps console through a read and a write", async () => {
  const { root } = await setup();
  const config = { ...(await readTorqConfig(root)), console: "https://torq-console.x.workers.dev/" };
  await writeTorqConfig(root, config);
  expect((await readTorqConfig(root)).console).toBe("https://torq-console.x.workers.dev");
  await Bun.write(join(root, "torq.json"), JSON.stringify({ ...config, console: 5 }));
  await expect(readTorqConfig(root)).rejects.toThrow(/console must be a string/);
  const { console: _drop, ...without } = config;
  await writeTorqConfig(root, without);
  expect(await readTorqConfig(root)).not.toHaveProperty("console");
});

test("torq deploy --help lists --domain and --force", async () => {
  const { ctx, lines } = await setup();
  expect(await runCli(["deploy", "--help"], ctx)).toBe(0);
  expect(lines.join("\n")).toContain("torq deploy [--domain <host>] [--force]");
});

test("config blocks", () => {
  const config = { appId: "a", channel: "c", server: null, workerName: "torq" };
  expect(infoPlistBlock(config, "https://s", ["k1:AAA", "k2:BBB"])).toContain("<string>k2:BBB</string>");
  expect(androidManifestBlock(config, "https://s", ["k1:AAA", "k2:BBB"])).toContain('android:value="k1:AAA,k2:BBB"');
});

test("a Cloudflare deploy keeps target in torq.json", async () => {
  const { root, ctx, server } = await setup({ health: healthOf({ ok: true, schema: 2 }) });
  const config = await readTorqConfig(root);
  await writeTorqConfig(root, { ...config, server: "https://old.example.workers.dev", target: "cloudflare" });
  await runDeploy(ctx, { run: fakeWrangler(), server });
  expect((await readTorqConfig(root)).target).toBe("cloudflare");
});
