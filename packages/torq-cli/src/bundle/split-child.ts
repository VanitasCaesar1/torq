// Runs in a child `bun` process started by split.ts, with the working directory the native build uses.
// Usage: bun split-child.ts '<json>'
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

interface ChildInput {
  bundlerDir: string;
  entry: string;
  platform: "ios" | "android";
  reactCompiler: boolean;
  assetsDir: string;
  outFile: string;
}

const input = JSON.parse(process.argv[2] ?? "") as ChildInput;
// NitroUI's own, unexported split function: the output matches what the native build compiles.
const { splitStaticFramework } = (await import(join(input.bundlerDir, "src/staticFramework.ts"))) as {
  splitStaticFramework: (entry: string, options: object) => Promise<{ framework: string; app: string }>;
};
const split = await splitStaticFramework(input.entry, {
  mode: "production",
  platform: input.platform,
  reactCompiler: input.reactCompiler,
  ...(input.platform === "ios" ? { assetCatalog: input.assetsDir } : { androidAssetsDirectory: input.assetsDir }),
});
await writeFile(input.outFile, split.app);
