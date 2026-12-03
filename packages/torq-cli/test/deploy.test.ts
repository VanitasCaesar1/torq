import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { androidManifestBlock, infoPlistBlock, runDeploy, type RunResult, type WranglerRunner } from "../src/commands/deploy";
import { runInit } from "../src/commands/init";
import { makeApp, makeContext } from "./helpers";

async function setup() {
  const root = await makeApp({ name: "MyApp" });
  const { ctx, lines } = makeContext(root);
  await runInit(ctx);
  const assets = join(root, "fake-server");
  await mkdir(join(assets, "migrations"), { recursive: true });
  await Bun.write(join(assets, "worker.js"), "// worker");
  await Bun.write(join(assets, "migrations/0001_init.sql"), "-- sql");
  await Bun.write(join(assets, "migrations/0002_next.sql"), "-- sql 2");
  return { root, ctx, lines, server: { workerFile: join(assets, "worker.js"), migrationsDir: join(assets, "migrations") } };
}

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });

test("deploy creates resources, writes the wrangler config and prints both blocks", async () => {
  const { root, ctx, lines, server } = await setup();
  const calls: { args: string[]; stdin?: string }[] = [];
  let databases: { name: string; uuid: string }[] = [];
  const run: WranglerRunner = async (args, options) => {
    calls.push({ args, stdin: options.stdin });
    const key = args.slice(0, 3).join(" ");
    if (key.startsWith("d1 list")) return ok(JSON.stringify(databases));
    if (key.startsWith("d1 create")) {
      databases = [{ name: "torq", uuid: "uuid-1" }];
      return ok();
    }
    if (key.startsWith("r2 bucket list")) return ok("name:           other\n");
    if (args[0] === "deploy") return ok("Deployed torq\n  https://torq.someone.workers.dev\n");
    return ok();
  };
  await runDeploy(ctx, { run, server });

  expect(calls.map((c) => c.args.join(" "))).toEqual([
    "whoami",
    "d1 list --json",
    "d1 create torq",
    "d1 list --json",
    "r2 bucket list",
    "r2 bucket create torq-bundles",
    "d1 migrations apply DB --remote",
    "deploy",
    "secret put TORQ_ADMIN_TOKEN",
  ]);
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(join(root, ".torq/admin-token")).mode & 0o777).toBe(0o600);
  expect(calls.at(-1)?.stdin).toBe(token);

  const wrangler = JSON.parse(await Bun.file(join(root, ".torq/server/wrangler.jsonc")).text());
  expect(wrangler).toMatchObject({
    name: "torq",
    main: "worker.js",
    compatibility_date: "2026-11-01",
    d1_databases: [{ binding: "DB", database_id: "uuid-1", migrations_dir: "migrations" }],
    r2_buckets: [{ binding: "BUNDLES", bucket_name: "torq-bundles" }],
  });
  expect(await Bun.file(join(root, ".torq/server/worker.js")).text()).toBe("// worker");
  expect(await Bun.file(join(root, ".torq/server/migrations/0001_init.sql")).exists()).toBe(true);
  expect(await Bun.file(join(root, ".torq/server/migrations/0002_next.sql")).exists()).toBe(true);
  expect((await Bun.file(join(root, "torq.json")).json()).server).toBe("https://torq.someone.workers.dev");

  const text = lines.join("\n");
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

test("deploy reuses existing resources and the existing admin token", async () => {
  const { root, ctx, server } = await setup();
  await Bun.write(join(root, ".torq/admin-token"), "kept\n");
  const calls: string[] = [];
  const run: WranglerRunner = async (args) => {
    calls.push(args.join(" "));
    if (args[0] === "d1" && args[1] === "list") return ok(JSON.stringify([{ name: "torq", uuid: "u" }]));
    if (args[0] === "r2") return ok("name:           torq-bundles\n");
    if (args[0] === "deploy") return ok("https://torq.x.workers.dev");
    return ok();
  };
  await runDeploy(ctx, { run, server });
  expect(calls.some((c) => c.startsWith("d1 create") || c.startsWith("r2 bucket create"))).toBe(false);
  expect((await Bun.file(join(root, ".torq/admin-token")).text()).trim()).toBe("kept");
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

test("config blocks", () => {
  const config = { appId: "a", channel: "c", server: null, workerName: "torq" };
  expect(infoPlistBlock(config, "https://s", ["k1:AAA", "k2:BBB"])).toContain("<string>k2:BBB</string>");
  expect(androidManifestBlock(config, "https://s", ["k1:AAA", "k2:BBB"])).toContain('android:value="k1:AAA,k2:BBB"');
});
