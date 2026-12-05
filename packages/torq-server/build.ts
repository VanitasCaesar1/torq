import { cp, readdir, rm } from "node:fs/promises";

const pkg = (await Bun.file(new URL("./package.json", import.meta.url)).json()) as { version: string };

/** The highest migration number, from the file names in `migrations/` (`0004_accounts.sql` is 4). */
async function schemaNumber(): Promise<number> {
  const numbers = (await readdir("migrations"))
    .map((name) => /^(\d+)_.+\.sql$/.exec(name)?.[1])
    .filter((digits): digits is string => digits !== undefined)
    .map(Number);
  if (numbers.length === 0) throw new Error("no migrations found in migrations/");
  return Math.max(...numbers);
}

const define = { __TORQ_VERSION__: JSON.stringify(pkg.version), __TORQ_SCHEMA__: String(await schemaNumber()) };

// The device Worker serves every app launch and takes no runtime dependency. The console Worker is its own bundle.
const workers = [
  { entry: "src/device.ts", name: "worker.js" },
  { entry: "src/console.ts", name: "console.js" },
];
for (const { entry, name } of workers) {
  const result = await Bun.build({
    entrypoints: [entry],
    outdir: "dist",
    naming: name,
    target: "browser",
    format: "esm",
    minify: true,
    define,
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
  console.log(`built dist/${name}`);
}

// The console's files: the dashboard builds its own `dist/`, and the console Worker serves a copy of it from `assets/`.
// `assets/` is generated and git ignores it. The CLI build copies it into the package.
const dashboard = Bun.spawnSync(["bun", "run", "--cwd", "../torq-dashboard", "build"], { stdout: "inherit", stderr: "inherit" });
if (dashboard.exitCode !== 0) process.exit(dashboard.exitCode ?? 1);
await rm("assets", { recursive: true, force: true });
// The Vite manifest is for the budget script, not for visitors.
await cp("../torq-dashboard/dist", "assets", { recursive: true, filter: (source) => !source.includes("/.vite") });
console.log("copied the dashboard build to assets/");

// The Docker entry runs under Bun, so it is built for Bun and keeps `bun:sqlite` as an import. It shares the handlers with
// the Workers but is a separate bundle: nothing in `worker.js` or `console.js` imports it, which `size` checks.
const bun = await Bun.build({
  entrypoints: ["src/bun.ts"],
  outdir: "dist",
  naming: "bun.js",
  target: "bun",
  format: "esm",
  minify: true,
  define,
});
if (!bun.success) {
  for (const log of bun.logs) console.error(log);
  process.exit(1);
}
console.log("built dist/bun.js");

// The console's files for the Docker image: the dashboard's build output, as the console Worker's `assets/` has it.
await rm("dist/console", { recursive: true, force: true });
await cp("../torq-dashboard/dist", "dist/console", { recursive: true, filter: (source) => !source.includes("/.vite") });
console.log("copied the dashboard build to dist/console/");
