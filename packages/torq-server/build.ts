const pkg = (await Bun.file(new URL("./package.json", import.meta.url)).json()) as { version: string };

const result = await Bun.build({
  entrypoints: ["src/index.ts"],
  outdir: "dist",
  naming: "worker.js",
  target: "browser",
  format: "esm",
  minify: true,
  define: { __TORQ_VERSION__: JSON.stringify(pkg.version) },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log("built dist/worker.js");
