import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { generateKeyPair, parseManifest, sha256Hex, verifyManifest } from "torq-protocol";
import type { BuildDeps } from "../src/bundle/build";
import type { SplitRequest } from "../src/bundle/split";
import { publishOptions, runPublish, type PublishOptions } from "../src/commands/publish";
import { parseCommand } from "../src/args";
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from "./helpers";

interface Posted {
  manifest: string;
  signature: string;
  rolloutPercent: string;
  bundle: Uint8Array;
}

let server: ReturnType<typeof Bun.serve>;
let reported: string[] = [];
const posted: Posted[] = [];
let root: string;
let publicSpki: string;
let primaryKeyId: string;

const nitro = { cliDir: "/cli", bundlerDir: "/bundler", hermesDir: "/hermes", cliVersion: "0.3.0" };
const splitCalls: SplitRequest[] = [];
const compileInputs: string[] = [];
const fakeBytecode = new Uint8Array([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, 1, 2, 3]);
const deps: BuildDeps = {
  resolve: async () => nitro,
  split: async (request) => {
    splitCalls.push(request);
    return sampleAppCode(`NitroModules.getHybridClass("storage.MMKV"); "nitro_font_${"e".repeat(64)}"`);
  },
  compile: async (_nitro, code) => {
    compileInputs.push(code);
    return new Uint8Array(fakeBytecode);
  },
};

const options = (argv: string[]): PublishOptions => publishOptions(parseCommand(argv) as never);

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.headers.get("authorization") !== "Bearer secret") return Response.json({ error: "unauthorized", message: "no" }, { status: 401 });
      if (url.pathname === "/v1/admin/binaries") {
        return Response.json({ binaries: reported.map((frameworkId) => ({ frameworkId, firstSeen: "2026-12-01" })) });
      }
      if (url.pathname === "/v1/admin/releases" && request.method === "POST") {
        const form = await request.formData();
        const bundle = form.get("bundle") as File;
        posted.push({
          manifest: form.get("manifest") as string,
          signature: form.get("signature") as string,
          rolloutPercent: form.get("rolloutPercent") as string,
          bundle: new Uint8Array(await bundle.arrayBuffer()),
        });
        return Response.json({ release: {} });
      }
      return Response.json({ error: "not_found", message: "x" }, { status: 404 });
    },
  });
  root = await makeApp({ name: "MyApp", ios: { project: "ios/Native.xcodeproj" } });
  const keys = await generateKeyPair();
  publicSpki = keys.publicSpkiBase64;
  await Bun.write(join(root, ".torq/private-key.pem"), keys.privatePem);
  await Bun.write(join(root, ".torq/public-key.txt"), `${keys.keyId}:${keys.publicSpkiBase64}\n`);
  primaryKeyId = keys.keyId;
  await Bun.write(
    join(root, "torq.json"),
    JSON.stringify({ appId: "myapp", channel: "production", server: `http://localhost:${server.port}`, workerName: "torq" }),
  );
});
afterAll(() => server.stop(true));

const env = { TORQ_ADMIN_TOKEN: "secret" };

describe("publish", () => {
  test("builds, signs and uploads one release per platform", async () => {
    reported = [FRAMEWORK_ID];
    posted.length = 0;
    splitCalls.length = 0;
    compileInputs.length = 0;
    const { ctx, lines } = makeContext(root, env);
    await runPublish(ctx, options(["publish", "--rollout", "10", "--message", "fix it"]), deps);

    expect(posted).toHaveLength(2);
    expect(splitCalls.map((c) => [c.platform, c.cwd])).toEqual([
      ["ios", join(root, "ios")],
      ["android", root],
    ]);
    expect(splitCalls[0]).toMatchObject({ entry: join(root, "src/index.tsx"), reactCompiler: true, bundlerDir: "/bundler" });

    for (const [index, item] of posted.entries()) {
      const manifest = parseManifest(item.manifest);
      expect(manifest).toMatchObject({
        appId: "myapp",
        channel: "production",
        frameworkId: FRAMEWORK_ID,
        message: "fix it",
        platform: index === 0 ? "ios" : "android",
        requires: { classes: ["storage.MMKV"], images: [], fonts: [`nitro_font_${"e".repeat(64)}`] },
      });
      expect(manifest.bundle).toEqual({ sha256: await sha256Hex(fakeBytecode), size: fakeBytecode.length });
      expect(item.bundle).toEqual(fakeBytecode);
      expect(item.rolloutPercent).toBe("10");
      expect(await verifyManifest(item.manifest, item.signature, publicSpki)).toBe(true);
      expect(compileInputs[index]?.startsWith(`globalThis.__torqUpdateId="${manifest.id}";\n`)).toBe(true);
    }
    expect(lines.filter((l) => l.startsWith("Published"))).toHaveLength(2);
  });

  test("refuses when no device reported the framework id, unless forced", async () => {
    reported = [];
    posted.length = 0;
    const { ctx } = makeContext(root, env);
    await expect(runPublish(ctx, options(["publish", "--platform", "android"]), deps)).rejects.toThrow(
      new RegExp(`${FRAMEWORK_ID}[\\s\\S]*--force`),
    );
    expect(posted).toHaveLength(0);
    await runPublish(ctx, options(["publish", "--platform", "android", "--force"]), deps);
    expect(posted).toHaveLength(1);
  });

  test("dry run prints the id, requirements and whether devices reported it, and uploads nothing", async () => {
    reported = [FRAMEWORK_ID];
    posted.length = 0;
    const { ctx, lines } = makeContext(root, env);
    await runPublish(ctx, options(["doctor", "--platform", "ios"]), deps);
    const text = lines.join("\n");
    expect(text).toContain(`framework id: ${FRAMEWORK_ID}`);
    expect(text).toContain("reported by devices: yes");
    expect(text).toContain("class storage.MMKV");
    expect(posted).toHaveLength(0);

    reported = [];
    const second = makeContext(root, env);
    await runPublish(second.ctx, options(["doctor", "--platform", "ios"]), deps);
    expect(second.lines.join("\n")).toContain("reported by devices: no");
  });

  test("dry run prints the signing keyId and whether .torq/public-key.txt matches", async () => {
    reported = [FRAMEWORK_ID];
    const same = makeContext(root, env);
    await runPublish(same.ctx, options(["doctor", "--platform", "ios"]), deps);
    expect(same.lines.join("\n")).toContain(`signing keyId: ${primaryKeyId}`);
    expect(same.lines.join("\n")).toContain(`has the same keyId (${primaryKeyId}): yes`);

    // TORQ_PRIVATE_KEY is a different key from the one the binary was configured with.
    const other = await generateKeyPair();
    const mismatch = makeContext(root, { ...env, TORQ_PRIVATE_KEY: other.privatePem });
    await runPublish(mismatch.ctx, options(["publish", "--platform", "ios", "--dry-run"]), deps);
    const text = mismatch.lines.join("\n");
    expect(text).toContain(`signing keyId: ${other.keyId}`);
    expect(text).toMatch(/has the same keyId: NO \(file has /);
    expect(text).toContain(primaryKeyId);

    // A backup key in the file counts as a match.
    const dir = await makeApp({ name: "WithBackup" });
    const primary = await generateKeyPair();
    const backup = await generateKeyPair();
    await Bun.write(join(dir, ".torq/private-key.pem"), primary.privatePem);
    await Bun.write(join(dir, ".torq/public-key.txt"), `${primary.keyId}:${primary.publicSpkiBase64}\n`);
    await Bun.write(join(dir, ".torq/backup-public-key.txt"), `${backup.keyId}:${backup.publicSpkiBase64}\n`);
    await Bun.write(join(dir, "torq.json"), JSON.stringify({ appId: "withbackup", channel: "production", server: null, workerName: "torq" }));
    const viaBackup = makeContext(dir, { TORQ_PRIVATE_KEY: backup.privatePem });
    await runPublish(viaBackup.ctx, options(["doctor", "--platform", "ios"]), deps);
    expect(viaBackup.lines.join("\n")).toContain(`has the same keyId (${backup.keyId}): yes (as the backup key)`);
  });

  test("a signing key is needed to publish but not to dry-run", async () => {
    const bare = await makeApp({ name: "Bare" });
    await Bun.write(join(bare, "torq.json"), JSON.stringify({ appId: "bare", channel: "production", server: null, workerName: "torq" }));
    const { ctx, lines } = makeContext(bare);
    await runPublish(ctx, options(["doctor", "--platform", "android"]), deps);
    expect(lines.join("\n")).toContain("not checked");
    expect(lines.join("\n")).toContain("signing key: not available");
    await expect(runPublish(ctx, options(["publish", "--platform", "android"]), deps)).rejects.toThrow(/signing key/);
  });

  test("TORQ_PRIVATE_KEY is used when set", async () => {
    reported = [FRAMEWORK_ID];
    posted.length = 0;
    const keys = await generateKeyPair();
    const bare = await makeApp({ name: "Bare" });
    await Bun.write(
      join(bare, "torq.json"),
      JSON.stringify({ appId: "bare", channel: "beta", server: `http://localhost:${server.port}`, workerName: "torq" }),
    );
    const { ctx } = makeContext(bare, { ...env, TORQ_PRIVATE_KEY: keys.privatePem });
    await runPublish(ctx, options(["publish", "--platform", "android", "--channel", "canary"]), deps);
    const manifest = parseManifest(posted[0]?.manifest ?? "");
    expect(manifest).toMatchObject({ channel: "canary", keyId: keys.keyId });
    expect(await verifyManifest(posted[0]?.manifest ?? "", posted[0]?.signature ?? "", keys.publicSpkiBase64)).toBe(true);
  });
});
