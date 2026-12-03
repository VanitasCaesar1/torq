// Runs only when NITRO_UI_EXAMPLE points at a NitroUI app (read only; outputs go to a temp directory).
// Builds for Android and iOS with Torq's pipeline and checks that the framework id is the one
// NitroUI's own `bundleStaticFramework` bakes into its bytecode for the same app and working directory.
import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, buildCwd, realBuildDeps } from "../src/bundle/build";
import { findPackageDir } from "../src/bundle/resolve";
import { readAppJson } from "../src/config";

const example = process.env.NITRO_UI_EXAMPLE;

test.skipIf(!example)("framework id matches NitroUI's own bundleStaticFramework", async () => {
  const root = await realpath(example as string);
  const app = await readAppJson(root);
  const cliDir = findPackageDir("nitro-ui-cli", root);
  const bundlerDir = cliDir && findPackageDir("nitro-ui-bundler", cliDir);
  const hermesDir = bundlerDir && findPackageDir("nitro-hermes", bundlerDir);
  if (!cliDir || !bundlerDir || !hermesDir) throw new Error("NitroUI is not installed in NITRO_UI_EXAMPLE");
  const nitro = { cliDir, bundlerDir, hermesDir, cliVersion: "unchecked" };

  const work = await mkdtemp(join(tmpdir(), "torq-real-"));
  try {
    const reference = join(work, "reference.ts");
    await Bun.write(
      reference,
      `import { join } from "node:path";
       const { bundleStaticFramework } = await import(join(process.argv[2], "src/release.ts"));
       const [, , , entry, out, platform, compiler] = process.argv;
       await bundleStaticFramework(entry, join(out, "main.hbc"), join(out, "framework.c"), join(out, "assets"), platform, compiler === "true");`,
    );
    for (const platform of ["android", "ios"] as const) {
      const out = join(work, platform);
      const cwd = buildCwd(root, app, platform);
      const ours = await buildBundle({ root, app, platform, nitro, releaseId: "00000000-0000-7000-8000-000000000000" }, realBuildDeps);
      const child = Bun.spawn(
        [process.execPath, reference, bundlerDir, join(root, app.entry), out, platform, String(app.reactCompiler)],
        { cwd, stdout: "pipe", stderr: "pipe" },
      );
      const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(exit, stderr).toBe(0);
      const hbc = (await readFile(join(out, "main.hbc"))).toString("latin1");
      expect(hbc.includes(ours.frameworkId)).toBe(true);
      expect(ours.bytecode.byteLength).toBeGreaterThan(8);
      expect(Buffer.from(ours.bytecode.subarray(0, 8)).toString("hex")).toBe("c61fbc03c103191f");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}, 600_000);
