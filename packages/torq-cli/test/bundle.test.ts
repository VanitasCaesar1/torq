import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, buildCwd } from "../src/bundle/build";
import { findPackageDir, isSupportedNitroUIVersion, resolveNitroUI } from "../src/bundle/resolve";
import { splitInChild } from "../src/bundle/split";
import { FRAMEWORK_ID, sampleAppCode } from "./helpers";

async function pkg(dir: string, name: string, version: string): Promise<string> {
  const path = join(dir, "node_modules", name);
  await mkdir(path, { recursive: true });
  await Bun.write(join(path, "package.json"), JSON.stringify({ name, version }));
  return realpath(path);
}

test("version range", () => {
  for (const v of ["0.3.0", "0.3.9"]) expect(isSupportedNitroUIVersion(v)).toBe(true);
  for (const v of ["0.2.1", "0.3.0-beta.1", "0.4.0", "1.3.0", "", "x"]) expect(isSupportedNitroUIVersion(v)).toBe(false);
});

test("NitroUI resolves cliDir from the app, bundlerDir from cliDir, hermesDir from bundlerDir", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "torq-resolve-")));
  const app = join(base, "app");
  await mkdir(join(app, "node_modules"), { recursive: true });
  // Isolated layout: each package's real folder sits in its own store entry and sees its
  // dependencies as symlinks beside it.
  const cliDir = await pkg(join(base, "store/cli"), "nitro-ui-cli", "0.3.0");
  const bundlerDir = await pkg(join(base, "store/bundler"), "nitro-ui-bundler", "0.3.0");
  const hermesDir = await pkg(join(base, "store/hermes"), "nitro-hermes", "0.3.0");
  await symlink(bundlerDir, join(base, "store/cli/node_modules/nitro-ui-bundler"));
  await symlink(hermesDir, join(base, "store/bundler/node_modules/nitro-hermes"));
  await symlink(cliDir, join(app, "node_modules/nitro-ui-cli"));

  expect(findPackageDir("nitro-ui-cli", app)).toBe(cliDir);
  expect(await resolveNitroUI(app)).toEqual({ cliDir, bundlerDir, hermesDir, cliVersion: "0.3.0" });
});

test("an unsupported nitro-ui-cli version is refused", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "torq-resolve-")));
  await pkg(base, "nitro-ui-cli", "0.2.1");
  await pkg(base, "nitro-ui-bundler", "0.2.1");
  await pkg(base, "nitro-hermes", "0.2.1");
  await expect(resolveNitroUI(base)).rejects.toThrow(/0\.2\.1 is not supported/);
});

test("the split child runs in the right working directory with NitroUI's options", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "torq-split-test-")));
  const bundlerDir = join(base, "bundler");
  await mkdir(join(bundlerDir, "src"), { recursive: true });
  await Bun.write(
    join(bundlerDir, "src/staticFramework.ts"),
    `export async function splitStaticFramework(entry, options) {
       return { framework: "", app: JSON.stringify({ cwd: process.cwd(), entry, options }) };
     }`,
  );
  const cwd = join(base, "ios");
  await mkdir(cwd);
  for (const platform of ["ios", "android"] as const) {
    const app = JSON.parse(
      await splitInChild({ bundlerDir, entry: "/app/src/index.tsx", platform, reactCompiler: false, cwd }),
    ) as { cwd: string; entry: string; options: Record<string, unknown> };
    expect(await realpath(app.cwd)).toBe(cwd);
    expect(app.entry).toBe("/app/src/index.tsx");
    const key = platform === "ios" ? "assetCatalog" : "androidAssetsDirectory";
    expect(app.options).toMatchObject({ mode: "production", platform, reactCompiler: false });
    expect(typeof app.options[key]).toBe("string");
    expect(app.options[platform === "ios" ? "androidAssetsDirectory" : "assetCatalog"]).toBeUndefined();
  }
});

test("a failing split reports its output", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "torq-split-test-")));
  await expect(
    splitInChild({ bundlerDir: join(base, "missing"), entry: "x", platform: "android", reactCompiler: true, cwd: base }),
  ).rejects.toThrow(/NitroUI split failed for android/);
});

test("buildBundle prepends the update id banner and reads the framework id", async () => {
  let compiled = "";
  const result = await buildBundle(
    {
      root: "/app",
      app: { name: "A", entry: "src/main.tsx", reactCompiler: true, iosProject: "ios/NitroUI.xcodeproj" },
      platform: "android",
      nitro: { cliDir: "", bundlerDir: "/b", hermesDir: "/h", cliVersion: "0.3.0" },
      releaseId: "id-1",
    },
    {
      split: async (request) => {
        expect(request).toMatchObject({ entry: "/app/src/main.tsx", cwd: "/app" });
        return sampleAppCode();
      },
      compile: async (_nitro, code) => {
        compiled = code;
        return new Uint8Array([1]);
      },
    },
  );
  expect(compiled.startsWith('globalThis.__torqUpdateId="id-1";\n')).toBe(true);
  expect(result.frameworkId).toBe(FRAMEWORK_ID);
});

test("buildCwd is the Xcode project's folder for iOS and the app root for Android", () => {
  const app = { name: "A", entry: "e", reactCompiler: true, iosProject: "NitroUI Example.xcodeproj" };
  expect(buildCwd("/r", app, "ios")).toBe("/r");
  expect(buildCwd("/r", { ...app, iosProject: "ios/NitroUI.xcodeproj" }, "ios")).toBe("/r/ios");
  expect(buildCwd("/r", app, "android")).toBe("/r");
});
