import { isAbsolute, join, dirname } from "node:path";
import type { AppJson } from "../config";
import { compileBytecode, findHermesc } from "./hermes";
import { resolveNitroUI, type NitroUI } from "./resolve";
import { extractFrameworkId, scanRequirements, type Requirements } from "./scan";
import { splitInChild, type SplitFunction } from "./split";

export interface BuildResult {
  frameworkId: string;
  requires: Requirements;
  bytecode: Uint8Array<ArrayBuffer>;
}

/** The steps that touch NitroUI and the compiler, injectable for tests. */
export interface BuildDeps {
  resolve: (appRoot: string) => Promise<NitroUI>;
  split: SplitFunction;
  compile: (nitro: NitroUI, code: string) => Promise<Uint8Array<ArrayBuffer>>;
}

export const realBuildDeps: BuildDeps = {
  resolve: resolveNitroUI,
  split: splitInChild,
  compile: (nitro, code) => compileBytecode(findHermesc(nitro.hermesDir), code),
};

/** The directory the native build runs in: the app root for Android, the Xcode project's folder for iOS. */
export function buildCwd(root: string, app: AppJson, platform: "ios" | "android"): string {
  if (platform === "android") return root;
  const project = isAbsolute(app.iosProject) ? app.iosProject : join(root, app.iosProject);
  return dirname(project);
}

/** Publish pipeline steps 4 to 8 for one platform. */
export async function buildBundle(
  input: { root: string; app: AppJson; platform: "ios" | "android"; nitro: NitroUI; releaseId: string },
  deps: Pick<BuildDeps, "split" | "compile">,
): Promise<BuildResult> {
  const { root, app, platform, nitro, releaseId } = input;
  const appCode = await deps.split({
    bundlerDir: nitro.bundlerDir,
    entry: join(root, app.entry),
    platform,
    reactCompiler: app.reactCompiler,
    cwd: buildCwd(root, app, platform),
  });
  const frameworkId = extractFrameworkId(appCode);
  const requires = scanRequirements(appCode);
  const withBanner = `globalThis.__torqUpdateId="${releaseId}";\n${appCode}`;
  const bytecode = await deps.compile(nitro, withBanner);
  return { frameworkId, requires, bytecode };
}
