import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { realBuildDeps } from "../src/bundle/build";
import { runCli } from "../src/cli";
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
    if (args[0] === "secret" && args[1] === "list") return ok("[]");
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
    "secret list --format json",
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
  const calls: { args: string[]; stdin?: string }[] = [];
  const run: WranglerRunner = async (args, options) => {
    calls.push({ args, stdin: options.stdin });
    if (args[0] === "d1" && args[1] === "list") return ok(JSON.stringify([{ name: "torq", uuid: "u" }]));
    if (args[0] === "r2") return ok("name:           torq-bundles\n");
    if (args[0] === "deploy") return ok("https://torq.x.workers.dev");
    if (args[0] === "secret" && args[1] === "list") return ok(JSON.stringify([{ name: "TORQ_ADMIN_TOKEN", type: "secret_text" }]));
    return ok();
  };
  await runDeploy(ctx, { run, server });
  const commands = calls.map((c) => c.args.join(" "));
  expect(commands.some((c) => c.startsWith("d1 create") || c.startsWith("r2 bucket create"))).toBe(false);
  expect(commands.indexOf("secret list --format json")).toBeGreaterThan(commands.indexOf("deploy"));
  expect(commands.indexOf("secret list --format json")).toBeLessThan(commands.indexOf("secret put TORQ_ADMIN_TOKEN"));
  expect(calls.at(-1)?.stdin).toBe("kept");
  expect((await Bun.file(join(root, ".torq/admin-token")).text()).trim()).toBe("kept");
});

interface FakeWorker {
  /** What `secret list` answers: the secret names, or `"missing"` for a Worker that does not exist. */
  secrets: string[] | "missing";
  /** Fail `secret put` (to see what a failed put leaves behind). */
  failPut?: boolean;
}

/** A wrangler that has its database and bucket already, and records each call. */
function fakeWrangler(worker: FakeWorker) {
  const calls: { args: string[]; stdin?: string }[] = [];
  const run: WranglerRunner = async (args, options) => {
    calls.push({ args, stdin: options.stdin });
    if (args[0] === "d1" && args[1] === "list") return ok(JSON.stringify([{ name: "torq", uuid: "u" }]));
    if (args[0] === "r2") return ok("name:           torq-bundles\n");
    if (args[0] === "deploy") return ok("https://torq.x.workers.dev");
    if (args[0] === "secret" && args[1] === "list") {
      if (worker.secrets === "missing") {
        return { code: 1, stdout: "", stderr: "This Worker does not exist on your account. [code: 10007]" };
      }
      return ok(JSON.stringify(worker.secrets.map((name) => ({ name, type: "secret_text" }))));
    }
    if (args[0] === "secret" && args[1] === "put" && worker.failPut) return { code: 1, stdout: "", stderr: "put failed" };
    return ok();
  };
  const commands = () => calls.map((c) => c.args.join(" "));
  const put = () => calls.find((c) => c.args[0] === "secret" && c.args[1] === "put");
  return { run, calls, commands, put };
}

test("deploy creates the admin token when the Worker has no secrets", async () => {
  const { root, ctx, server } = await setup();
  const wrangler = fakeWrangler({ secrets: ["OTHER_SECRET"] });
  await runDeploy(ctx, { run: wrangler.run, server });
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(wrangler.put()?.stdin).toBe(token);
});

test("deploy counts a missing Worker as no secrets", async () => {
  const { root, ctx, server } = await setup();
  const wrangler = fakeWrangler({ secrets: "missing" });
  await runDeploy(ctx, { run: wrangler.run, server });
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(wrangler.put()?.stdin).toBe(token);
});

test("deploy stops when the secret exists and this folder has no token", async () => {
  const { root, ctx, server } = await setup();
  const wrangler = fakeWrangler({ secrets: ["TORQ_ADMIN_TOKEN"] });
  await expect(runDeploy(ctx, { run: wrangler.run, server })).rejects.toThrow(
    "Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token",
  );
  expect(wrangler.put()).toBeUndefined();
  expect(await Bun.file(join(root, ".torq/admin-token")).exists()).toBe(false);
  expect((await Bun.file(join(root, "torq.json")).json()).server).toBeNull();
});

test("deploy stops when the secret exists and the token file is empty", async () => {
  const { root, ctx, server } = await setup();
  await Bun.write(join(root, ".torq/admin-token"), "\n");
  const wrangler = fakeWrangler({ secrets: ["TORQ_ADMIN_TOKEN"] });
  await expect(runDeploy(ctx, { run: wrangler.run, server })).rejects.toThrow(/--rotate-admin-token/);
  expect(wrangler.put()).toBeUndefined();
});

test("deploy uses TORQ_ADMIN_TOKEN from the environment and does not write it to a file", async () => {
  const { root, ctx, server } = await setup();
  const wrangler = fakeWrangler({ secrets: ["TORQ_ADMIN_TOKEN"] });
  const withEnv = { ...ctx, env: { TORQ_ADMIN_TOKEN: " from-env \n" } };
  await runDeploy(withEnv, { run: wrangler.run, server });
  expect(wrangler.put()?.stdin).toBe("from-env");
  expect(await Bun.file(join(root, ".torq/admin-token")).exists()).toBe(false);
});

test("deploy fails with the wrangler output when secret list fails for another reason", async () => {
  const { root, ctx, server } = await setup();
  const base = fakeWrangler({ secrets: [] });
  const run: WranglerRunner = async (args, options) =>
    args[0] === "secret" && args[1] === "list" ? { code: 1, stdout: "", stderr: "API error 9109" } : base.run(args, options);
  await expect(runDeploy(ctx, { run, server })).rejects.toThrow(/secret list failed:\nAPI error 9109/);
  expect(base.put()).toBeUndefined();
  expect(await Bun.file(join(root, ".torq/admin-token")).exists()).toBe(false);
});

test("--rotate-admin-token replaces the token file and the secret", async () => {
  const { root, ctx, lines, server } = await setup();
  await Bun.write(join(root, ".torq/admin-token"), "old-token\n");
  await chmod(join(root, ".torq/admin-token"), 0o644);
  const wrangler = fakeWrangler({ secrets: ["TORQ_ADMIN_TOKEN"] });
  await runDeploy(ctx, { run: wrangler.run, server }, { rotateAdminToken: true });
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(token).not.toBe("old-token");
  expect(statSync(join(root, ".torq/admin-token")).mode & 0o777).toBe(0o600);
  expect(wrangler.put()?.stdin).toBe(token);
  expect(lines.join("\n")).not.toContain(token);
});

test("--rotate-admin-token works without a token file or an existing secret", async () => {
  const { root, ctx, server } = await setup();
  const wrangler = fakeWrangler({ secrets: [] });
  await runDeploy(ctx, { run: wrangler.run, server }, { rotateAdminToken: true });
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(wrangler.put()?.stdin).toBe(token);
});

test("--rotate-admin-token ignores TORQ_ADMIN_TOKEN and says it is now stale", async () => {
  const { root, ctx, lines, server } = await setup();
  const wrangler = fakeWrangler({ secrets: ["TORQ_ADMIN_TOKEN"] });
  const withEnv = { ...ctx, env: { TORQ_ADMIN_TOKEN: "stale" } };
  await runDeploy(withEnv, { run: wrangler.run, server }, { rotateAdminToken: true });
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(wrangler.put()?.stdin).toBe(token);
  expect(token).not.toBe("stale");
  expect(lines.join("\n")).toContain("TORQ_ADMIN_TOKEN is set here and still holds the old token");
});

test("a failed secret put during rotation keeps the old token file", async () => {
  const { root, ctx, server } = await setup();
  await Bun.write(join(root, ".torq/admin-token"), "old-token\n");
  const wrangler = fakeWrangler({ secrets: ["TORQ_ADMIN_TOKEN"], failPut: true });
  await expect(runDeploy(ctx, { run: wrangler.run, server }, { rotateAdminToken: true })).rejects.toThrow(/secret put failed/);
  expect((await Bun.file(join(root, ".torq/admin-token")).text()).trim()).toBe("old-token");
});

test("a failed first secret put keeps the new token so the next deploy sets it", async () => {
  const { root, ctx, server } = await setup();
  const failing = fakeWrangler({ secrets: [], failPut: true });
  await expect(runDeploy(ctx, { run: failing.run, server })).rejects.toThrow(/secret put failed/);
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  const retry = fakeWrangler({ secrets: [] });
  await runDeploy(ctx, { run: retry.run, server });
  expect(retry.put()?.stdin).toBe(token);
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

test("torq deploy --rotate-admin-token reaches runDeploy", async () => {
  const { root, ctx, server } = await setup();
  await Bun.write(join(root, ".torq/admin-token"), "old-token\n");
  const wrangler = fakeWrangler({ secrets: ["TORQ_ADMIN_TOKEN"] });
  const deps = { build: realBuildDeps, deploy: () => ({ run: wrangler.run, server }) };
  expect(await runCli(["deploy", "--rotate-admin-token"], ctx, deps)).toBe(0);
  const token = (await Bun.file(join(root, ".torq/admin-token")).text()).trim();
  expect(token).not.toBe("old-token");
  expect(wrangler.put()?.stdin).toBe(token);
});

test("config blocks", () => {
  const config = { appId: "a", channel: "c", server: null, workerName: "torq" };
  expect(infoPlistBlock(config, "https://s", ["k1:AAA", "k2:BBB"])).toContain("<string>k2:BBB</string>");
  expect(androidManifestBlock(config, "https://s", ["k1:AAA", "k2:BBB"])).toContain('android:value="k1:AAA,k2:BBB"');
});
