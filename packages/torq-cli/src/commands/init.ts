import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateKeyPair } from "torq-protocol";
import { findAppRoot, readAppJson, torqJsonPath, writeTorqConfig } from "../config";
import type { Context } from "../context";
import { CliError } from "../errors";
import { writePin } from "./pin";

export async function runInit(ctx: Context, noPin = false): Promise<void> {
  const root = findAppRoot(ctx.cwd);
  const app = await readAppJson(root);
  if (await Bun.file(torqJsonPath(root)).exists()) throw new CliError("torq.json already exists; init does nothing");
  const privateKeyPath = join(root, ".torq/private-key.pem");
  if (await Bun.file(privateKeyPath).exists()) throw new CliError(".torq/private-key.pem already exists; init does not overwrite keys");
  const backupPath = join(root, ".torq/backup-private-key.pem");
  if (await Bun.file(backupPath).exists()) throw new CliError(".torq/backup-private-key.pem already exists; init does not overwrite keys");

  const appId = app.name.toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(appId)) throw new CliError(`app.json name "${app.name}" does not make a valid appId`);
  await writeTorqConfig(root, { appId, channel: "production", server: null, workerName: "torq" });

  const keys = await generateKeyPair();
  const backup = await generateKeyPair();
  await mkdir(join(root, ".torq"), { recursive: true });
  // Bun.write ignores `mode`, so node:fs writes the keys owner-only.
  await writeFile(privateKeyPath, keys.privatePem, { mode: 0o600 });
  await Bun.write(join(root, ".torq/public-key.txt"), `${keys.keyId}:${keys.publicSpkiBase64}\n`);
  await writeFile(backupPath, backup.privatePem, { mode: 0o600 });
  await Bun.write(join(root, ".torq/backup-public-key.txt"), `${backup.keyId}:${backup.publicSpkiBase64}\n`);

  const gitignore = Bun.file(join(root, ".gitignore"));
  const existing = (await gitignore.exists()) ? await gitignore.text() : "";
  if (!existing.split("\n").some((line) => line.trim() === ".torq/" || line.trim() === ".torq")) {
    const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
    await Bun.write(gitignore, `${prefix}.torq/\n`);
  }

  ctx.out(`Wrote torq.json (appId "${appId}", channel "production").`);
  ctx.out(`Wrote .torq/private-key.pem and .torq/public-key.txt. Key id: ${keys.keyId}.`);
  ctx.out(`Wrote .torq/backup-private-key.pem and .torq/backup-public-key.txt. Backup key id: ${backup.keyId}.`);
  ctx.out(
    "Warning: move .torq/backup-private-key.pem offline (a password manager or offline storage) and delete the local copy. " +
      "Keep .torq/backup-public-key.txt: `torq deploy` prints both public keys.",
  );
  if (noPin) ctx.out("Skipped the framework pin (--no-pin). Run `torq pin` later; see the docs on framework id stability.");
  else {
    try {
      for (const line of await writePin(root)) ctx.out(line);
    } catch (error) {
      ctx.out(`Framework pin not written: ${error instanceof Error ? error.message : String(error)}. Run \`torq pin\` once the dependencies are installed.`);
    }
  }
  ctx.out("Keep the private key secret; CI can pass it as TORQ_PRIVATE_KEY. Next: `torq deploy`.");
}
