import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "../errors";

export interface SplitRequest {
  bundlerDir: string;
  /** Absolute path of the app entry. */
  entry: string;
  platform: "ios" | "android";
  reactCompiler: boolean;
  /** Working directory the native build uses. */
  cwd: string;
}

/** Produces the app half of NitroUI's static-framework split (the `app` string). */
export type SplitFunction = (request: SplitRequest) => Promise<string>;

/** `split-child.js` next to the bundled CLI, or `split-child.ts` when run from source. */
export function splitChildPath(): string {
  for (const relative of ["./split-child.js", "./split-child.ts", "./bundle/split-child.ts"]) {
    const path = fileURLToPath(new URL(relative, import.meta.url));
    if (existsSync(path)) return path;
  }
  throw new CliError("split-child script not found; build torq-cli again");
}

/** Runs the split in a child `bun` process whose working directory is `request.cwd` (step 4). */
export const splitInChild: SplitFunction = async (request) => {
  const work = await mkdtemp(join(tmpdir(), "torq-split-"));
  try {
    const assetsDir = join(work, "assets");
    const outFile = join(work, "app.js");
    const input = {
      bundlerDir: request.bundlerDir,
      entry: request.entry,
      platform: request.platform,
      reactCompiler: request.reactCompiler,
      assetsDir,
      outFile,
    };
    const child = Bun.spawn([process.execPath, splitChildPath(), JSON.stringify(input)], {
      cwd: request.cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exit !== 0) throw new CliError(`NitroUI split failed for ${request.platform} (exit ${exit}):\n${(stderr || stdout).trim()}`);
    return await readFile(outFile, "utf8");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};
