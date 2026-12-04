import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseCommand, type ParsedCommand } from "../src/args";
import { runInsights } from "../src/commands/insights";
import { runReleases } from "../src/commands/releases";
import { runRollback } from "../src/commands/rollback";
import { runRollout } from "../src/commands/rollout";
import { makeApp, makeContext } from "./helpers";

interface Call {
  method: string;
  path: string;
  body: unknown;
}
const calls: Call[] = [];
let server: ReturnType<typeof Bun.serve>;
let root: string;

const release = (id: string, enabled: boolean, seq: number) => ({
  seq,
  id,
  appId: "myapp",
  platform: "ios",
  channel: "production",
  frameworkId: "f",
  manifest: "{}",
  signature: "s",
  bundleSha256: "h",
  bundleSize: 1,
  rolloutPercent: 100,
  enabled,
  message: null,
  createdAt: "2026-12-01T00:00:00.000Z",
});

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      calls.push({ method: request.method, path: url.pathname + url.search, body: text ? JSON.parse(text) : null });
      if (request.headers.get("authorization") !== "Bearer secret") return Response.json({ error: "unauthorized", message: "no" }, { status: 401 });
      if (request.method === "GET" && url.pathname === "/v1/admin/releases") {
        return Response.json({ releases: [release("r3", false, 3), release("r2", true, 2), release("r1", true, 1)] });
      }
      if (request.method === "PATCH") return Response.json({ release: release("r2", false, 2) });
      if (url.pathname === "/v1/admin/rollback") return Response.json({ disabled: 2, enabledId: null });
      if (url.pathname === "/v1/admin/insights") {
        return Response.json({
          rows: [
            { releaseId: "r2", day: "2026-12-01", event: "downloaded", reason: "", count: 5 },
            { releaseId: "r2", day: "2026-12-01", event: "failed", reason: "load_error", count: 2 },
            { releaseId: "embedded:myapp:ios:production", day: "2026-12-01", event: "active", reason: "", count: 9 },
          ],
        });
      }
      return Response.json({ error: "not_found", message: "x" }, { status: 404 });
    },
  });
  root = await makeApp();
  await Bun.write(
    join(root, "torq.json"),
    JSON.stringify({ appId: "myapp", channel: "production", server: `http://localhost:${server.port}`, workerName: "torq" }),
  );
});
afterAll(() => server.stop(true));

const parse = (argv: string[]): ParsedCommand => parseCommand(argv) as ParsedCommand;
const env = { TORQ_ADMIN_TOKEN: "secret" };

describe("rollback", () => {
  test("no flag disables the newest enabled release with PATCH", async () => {
    calls.length = 0;
    const { ctx, lines } = makeContext(root, env);
    await runRollback(ctx, parse(["rollback", "--platform", "ios"]));
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /v1/admin/releases?appId=myapp&platform=ios&channel=production&limit=100",
      "PATCH /v1/admin/releases/r2",
    ]);
    expect(calls[1]?.body).toEqual({ enabled: false });
    expect(lines.join("\n")).toContain("r2");
  });

  test("--to calls the admin rollback with `to`", async () => {
    calls.length = 0;
    const { ctx } = makeContext(root, env);
    await runRollback(ctx, parse(["rollback", "--platform", "android", "--channel", "beta", "--to", "r1"]));
    expect(calls).toEqual([
      { method: "POST", path: "/v1/admin/rollback", body: { appId: "myapp", platform: "android", channel: "beta", to: "r1" } },
    ]);
  });

  test("--embedded calls the admin rollback without `to`", async () => {
    calls.length = 0;
    const { ctx } = makeContext(root, env);
    await runRollback(ctx, parse(["rollback", "--platform", "ios", "--embedded"]));
    expect(calls).toEqual([
      { method: "POST", path: "/v1/admin/rollback", body: { appId: "myapp", platform: "ios", channel: "production" } },
    ]);
  });

  test("needs a platform and rejects --to with --embedded", async () => {
    const { ctx } = makeContext(root, env);
    await expect(runRollback(ctx, parse(["rollback"]))).rejects.toThrow(/--platform/);
    await expect(runRollback(ctx, parse(["rollback", "--platform", "ios", "--to", "x", "--embedded"]))).rejects.toThrow(/not both/);
  });
});

describe("rollout", () => {
  test("percent, stop and resume", async () => {
    const { ctx } = makeContext(root, env);
    calls.length = 0;
    await runRollout(ctx, parse(["rollout", "r2", "--percent", "50"]));
    await runRollout(ctx, parse(["rollout", "r2", "--stop"]));
    await runRollout(ctx, parse(["rollout", "r2", "--resume"]));
    expect(calls.map((c) => c.body)).toEqual([{ rolloutPercent: 50 }, { enabled: false }, { enabled: true }]);
    await expect(runRollout(ctx, parse(["rollout", "r2"]))).rejects.toThrow(/exactly one/);
  });
});

describe("releases and insights", () => {
  test("releases prints a table", async () => {
    const { ctx, lines } = makeContext(root, env);
    await runReleases(ctx, parse(["releases", "--platform", "ios", "--limit", "5"]));
    expect(lines[0]).toMatch(/^id\s+platform\s+created\s+rollout\s+enabled\s+message/);
    expect(lines[0]).toContain("r3");
  });

  test("insights prints one table per release with a failure summary", async () => {
    const { ctx, lines } = makeContext(root, env);
    await runInsights(ctx, parse(["insights", "--platform", "ios", "--days", "7"]));
    const text = lines.join("\n");
    expect(text).toContain("downloaded");
    expect(text).toMatch(/2026-12-01\s+5\s+0\s+0\s+2\s+0\s+load_error:2/);
    expect(text).toContain("embedded:myapp:ios:production");
    expect(calls.at(-1)?.path).toContain("days=7");
  });

  test("insights --json carries the derived fields", async () => {
    const { ctx, lines } = makeContext(root, env);
    await runInsights(ctx, parse(["insights", "--platform", "ios", "--json"]), new Date("2026-12-02T10:00:00Z"));
    const out = JSON.parse(lines.join("\n"));
    const r2 = out.platforms[0].releases.find((r: { releaseId: string }) => r.releaseId === "r2");
    expect(r2).toMatchObject({ downloaded: 5, failed: 2, failureRate: 1, notYetRun: 5, adoptionPercent: 0 });
    expect(out.platforms[0].rows).toHaveLength(3);
  });

  test("a wrong token is reported", async () => {
    const { ctx } = makeContext(root, { TORQ_ADMIN_TOKEN: "nope" });
    await expect(runReleases(ctx, parse(["releases", "--platform", "ios"]))).rejects.toThrow(/401.*unauthorized/);
  });
});
