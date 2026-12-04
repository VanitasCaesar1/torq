import { readdir } from "node:fs/promises";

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
