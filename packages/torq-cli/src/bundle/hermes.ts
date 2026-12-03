import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError } from "../errors";
import { findPackageDir } from "./resolve";

/** NitroUI's own flags (packages/bundler/src/release.ts). */
export const HERMESC_FLAGS = ["-O", "-g0", "-Xes6-block-scoping", "-Xasync-generators", "-emit-binary"] as const;

/** `hermescPath` from nitro-hermes: `<nitro-hermes-<platform>-<arch>>/bin/hermesc`. */
export function findHermesc(hermesDir: string): string {
  const host = `${process.platform}-${process.arch}`;
  const dir = findPackageDir(`nitro-hermes-${host}`, hermesDir);
  if (!dir) {
    throw new CliError(`nitro-hermes has no compiler for ${host}. Torq publishes from macOS arm64 or Linux x64`);
  }
  return join(dir, "bin", "hermesc");
}

/** Compiles app code to Hermes bytecode with `hermesc`. */
export async function compileBytecode(hermescPath: string, code: string): Promise<Uint8Array<ArrayBuffer>> {
  const dir = await mkdtemp(join(tmpdir(), "torq-hermesc-"));
  try {
    await writeFile(join(dir, "main.js"), code);
    const child = Bun.spawn([hermescPath, ...HERMESC_FLAGS, "-out", "main.hbc", "main.js"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exit !== 0) throw new CliError(`hermesc failed (exit ${exit}):\n${(stderr || stdout).trim()}`);
    return new Uint8Array(await readFile(join(dir, "main.hbc")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
