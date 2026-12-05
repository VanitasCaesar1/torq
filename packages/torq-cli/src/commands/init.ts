import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateKeyPair } from "torq-protocol";
import { stringOption, type ParsedCommand } from "../args";
import { findAppRoot, readAppJson, torqJsonPath, writeTorqConfig, type DeployTarget } from "../config";
import type { Context } from "../context";
import { parseServerUrl } from "../docker";
import { CliError } from "../errors";
import { writePin } from "./pin";

export interface InitOptions {
  noPin?: boolean;
  target?: DeployTarget;
  /** The Docker server's address. Only with `target: "docker"`. */
  serverUrl?: string;
}

export function initOptions(parsed: ParsedCommand): InitOptions {
  const target = stringOption(parsed.values.target);
  if (target !== undefined && target !== "cloudflare" && target !== "docker") {
    throw new CliError('--target must be "cloudflare" or "docker"');
  }
  return { noPin: parsed.values["no-pin"] === true, target, serverUrl: stringOption(parsed.values["server-url"]) };
}

export async function runInit(ctx: Context, options: InitOptions = {}): Promise<void> {
  const { noPin = false, target } = options;
  // Checked before anything is written, so a bad address leaves no torq.json behind.
  let server: string | null = null;
  if (target === "docker") {
    if (!options.serverUrl) throw new CliError("--target docker needs --server-url, for example https://torq.example.com");
    server = parseServerUrl(options.serverUrl).origin;
  } else if (options.serverUrl !== undefined) {
    throw new CliError("--server-url is only for --target docker. On Cloudflare, `torq deploy` sets the server");
  }
  const root = findAppRoot(ctx.cwd);
  const app = await readAppJson(root);
  if (await Bun.file(torqJsonPath(root)).exists()) throw new CliError("torq.json already exists; init does nothing");
  const privateKeyPath = join(root, ".torq/private-key.pem");
  if (await Bun.file(privateKeyPath).exists()) throw new CliError(".torq/private-key.pem already exists; init does not overwrite keys");
  const backupPath = join(root, ".torq/backup-private-key.pem");
  if (await Bun.file(backupPath).exists()) throw new CliError(".torq/backup-private-key.pem already exists; init does not overwrite keys");

  const appId = app.name.toLowerCase();
  if (!/^[a-z0-9-]{1,64}$/.test(appId)) throw new CliError(`app.json name "${app.name}" does not make a valid appId`);
  // The default target is not written, so a Cloudflare project's torq.json stays as it was.
  await writeTorqConfig(root, {
    appId,
    channel: "production",
    server,
    workerName: "torq",
    ...(target === "docker" ? { console: server as string, target } : {}),
  });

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

  ctx.out(`Wrote torq.json (appId "${appId}", channel "production"${target === "docker" ? `, target "docker", server ${server}` : ""}).`);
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
  ctx.out(
    `Keep the private key secret; CI can pass it as TORQ_PRIVATE_KEY. Next: \`torq deploy\`${target === "docker" ? " (it writes the Docker folder)" : ""}.`,
  );
}
