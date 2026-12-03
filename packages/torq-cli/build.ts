import { cp, mkdir, rm } from "node:fs/promises";

const pkg = (await Bun.file(new URL("./package.json", import.meta.url)).json()) as { version: string };

// The CLI copies the server worker, so the server must be built first.
const worker = Bun.file("../torq-server/dist/worker.js");
if (!(await worker.exists())) {
  console.error("packages/torq-server/dist/worker.js is missing. Run the torq-server build first.");
  process.exit(1);
}

await rm("dist/server", { recursive: true, force: true });

// bin.js carries torq-protocol; split-child.js and pin-child.js run in separate `bun` processes.
const result = await Bun.build({
  entrypoints: ["src/bin.ts", "src/bundle/split-child.ts", "src/bundle/pin-child.ts"],
  outdir: "dist",
  naming: "[name].js",
  target: "bun",
  format: "esm",
  define: { __TORQ_CLI_VERSION__: JSON.stringify(pkg.version) },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

await mkdir("dist/server", { recursive: true });
await cp("../torq-server/dist/worker.js", "dist/server/worker.js");
await cp("../torq-server/migrations", "dist/server/migrations", { recursive: true });

const bin = Bun.file("dist/bin.js");
const text = await bin.text();
if (!text.startsWith("#!")) await Bun.write("dist/bin.js", `#!/usr/bin/env bun\n${text}`);
await Bun.$`chmod +x dist/bin.js`;
console.log("built dist/bin.js, dist/split-child.js, dist/pin-child.js, dist/server/");
