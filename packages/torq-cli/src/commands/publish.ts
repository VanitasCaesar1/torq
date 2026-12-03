import { canonicalManifest, parseManifest, sha256Hex, signManifest, type Manifest, type Platform } from "torq-protocol";
import { AdminApi } from "../api";
import { intOption, platformOption, platformsOf, stringOption, type ParsedCommand } from "../args";
import { buildBundle, type BuildDeps, type BuildResult } from "../bundle/build";
import { findAppRoot, readAdminToken, readAppJson, readPrivateKey, readTorqConfig } from "../config";
import type { Context } from "../context";
import { CliError } from "../errors";
import { keyIdOfPrivatePem } from "../keys";

export interface PublishOptions {
  platform: "ios" | "android" | "all";
  channel?: string;
  rollout: number;
  message?: string;
  force: boolean;
  dryRun: boolean;
}

export function publishOptions(parsed: ParsedCommand): PublishOptions {
  const isDoctor = parsed.command === "doctor";
  const message = stringOption(parsed.values.message);
  if (message !== undefined && message.length > 200) throw new CliError("--message must be at most 200 characters");
  return {
    platform: platformOption(parsed.values.platform, "all"),
    channel: stringOption(parsed.values.channel),
    rollout: intOption(parsed.values.rollout, "rollout", 1, 100) ?? 100,
    message,
    force: parsed.values.force === true,
    dryRun: isDoctor || parsed.values["dry-run"] === true,
  };
}

interface Built extends BuildResult {
  platform: Platform;
  releaseId: string;
  reported: boolean | null;
}

function describe(built: Built): string[] {
  const { requires } = built;
  const reported =
    built.reported === null ? "not checked (no server or admin token)" : built.reported ? "yes" : "no";
  return [
    `${built.platform}:`,
    `  framework id: ${built.frameworkId}`,
    `  reported by devices: ${reported}`,
    `  bytecode: ${built.bytecode.byteLength} bytes`,
    `  requires: ${requires.classes.length} classes, ${requires.images.length} images, ${requires.fonts.length} fonts`,
    ...requires.classes.map((c) => `    class ${c}`),
    ...requires.images.map((n) => `    image ${n}`),
    ...requires.fonts.map((n) => `    font ${n}`),
  ];
}

export async function runPublish(ctx: Context, options: PublishOptions, deps: BuildDeps): Promise<void> {
  const root = findAppRoot(ctx.cwd);
  const app = await readAppJson(root);
  const config = await readTorqConfig(root);
  const channel = options.channel ?? config.channel;
  const privatePem = options.dryRun ? null : await readPrivateKey(root, ctx);
  const nitro = await deps.resolve(root);

  let api: AdminApi | null = null;
  if (config.server) {
    try {
      api = new AdminApi(config.server, await readAdminToken(root, ctx), ctx.fetch);
    } catch (error) {
      if (!options.dryRun) throw error;
    }
  } else if (!options.dryRun) {
    throw new CliError("torq.json has no server yet. Run `torq deploy` first");
  }

  const built: Built[] = [];
  for (const platform of platformsOf(options.platform)) {
    const releaseId = Bun.randomUUIDv7();
    ctx.out(`Building ${platform}`);
    const result = await buildBundle({ root, app, platform, nitro, releaseId }, deps);
    let reported: boolean | null = null;
    if (api) {
      const binaries = await api.binaries({ appId: config.appId, platform });
      reported = binaries.some((b) => b.frameworkId === result.frameworkId);
    }
    built.push({ ...result, platform, releaseId, reported });
  }

  if (options.dryRun) {
    for (const item of built) for (const line of describe(item)) ctx.out(line);
    return;
  }

  const unreported = built.filter((b) => b.reported === false);
  if (unreported.length > 0 && !options.force) {
    const lines = unreported.map((b) => `  ${b.platform}: ${b.frameworkId}`);
    throw new CliError(
      `no device has reported this framework id, so no device can run the update. A store build is needed.\n${lines.join("\n")}\nUse --force to publish anyway.`,
    );
  }

  const keyId = await keyIdOfPrivatePem(privatePem as string);
  for (const item of built) {
    const manifest: Manifest = {
      v: 1,
      id: item.releaseId,
      keyId,
      appId: config.appId,
      platform: item.platform,
      channel,
      frameworkId: item.frameworkId,
      bundle: { sha256: await sha256Hex(item.bytecode), size: item.bytecode.byteLength },
      requires: item.requires,
      createdAt: new Date().toISOString(),
      ...(options.message ? { message: options.message } : {}),
    };
    const text = canonicalManifest(manifest);
    parseManifest(text);
    const signature = await signManifest(text, privatePem as string);
    await (api as AdminApi).createRelease({ manifest: text, signature, bundle: item.bytecode, rolloutPercent: options.rollout });
    ctx.out(`Published ${item.platform} release ${item.releaseId} (channel ${channel}, rollout ${options.rollout}%)`);
    if (item.reported === false) ctx.out("  warning: no device has reported this framework id; no device will receive it");
  }
}
