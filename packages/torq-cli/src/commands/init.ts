import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateKeyPair } from "torq-protocol";
import { findAppRoot, readAppJson, torqJsonPath, writeTorqConfig } from "../config";
import type { Context } from "../context";
import { CliError } from "../errors";

export async function runInit(ctx: Context): Promise<void> {
  const root = findAppRoot(ctx.cwd);
  const app = await readAppJson(root);
  if (await Bun.file(torqJsonPath(root)).exists()) throw new CliError("torq.json already exists; init does nothing");
  const privateKeyPath = join(root, ".torq/private-key.pem");
  if (await Bun.file(privateKeyPath).exists()) throw new CliError(".torq/private-key.pem already exists; init does not overwrite keys");

  const appId = app.name.toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(appId)) throw new CliError(`app.json name "${app.name}" does not make a valid appId`);
  await writeTorqConfig(root, { appId, channel: "production", server: null, workerName: "torq" });

  const keys = await generateKeyPair();
  await mkdir(join(root, ".torq"), { recursive: true });
  // Bun.write ignores `mode`, so node:fs writes the key owner-only.
  await writeFile(privateKeyPath, keys.privatePem, { mode: 0o600 });
  await Bun.write(join(root, ".torq/public-key.txt"), `${keys.keyId}:${keys.publicSpkiBase64}\n`);

  const gitignore = Bun.file(join(root, ".gitignore"));
  const existing = (await gitignore.exists()) ? await gitignore.text() : "";
  if (!existing.split("\n").some((line) => line.trim() === ".torq/" || line.trim() === ".torq")) {
    const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
    await Bun.write(gitignore, `${prefix}.torq/\n`);
  }

  ctx.out(`Wrote torq.json (appId "${appId}", channel "production").`);
  ctx.out(`Wrote .torq/private-key.pem and .torq/public-key.txt. Key id: ${keys.keyId}.`);
  ctx.out("Keep the private key secret; CI can pass it as TORQ_PRIVATE_KEY. Next: `torq deploy`.");
}
