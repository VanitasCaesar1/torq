import { randomBytes } from "node:crypto";
import { chmod, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findAdminToken, findAppRoot, readPublicKeys, readTorqConfig, writeTorqConfig, type TorqConfig } from "../config";
import type { Context } from "../context";
import { CliError } from "../errors";

export const WRANGLER = "wrangler@4.170.0";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `bunx wrangler@4.170.0 <args>`. Injected so tests do not need Cloudflare. */
export type WranglerRunner = (args: string[], options: { cwd: string; stdin?: string }) => Promise<RunResult>;

export const runWrangler: WranglerRunner = async (args, { cwd, stdin }) => {
  const child = Bun.spawn(["bunx", WRANGLER, ...args], {
    cwd,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
};

export interface DeployDeps {
  run: WranglerRunner;
  /** The bundled server: `worker.js` and the `migrations/` folder. */
  server: { workerFile: string; migrationsDir: string };
}

/** `dist/server` next to the bundled CLI, or the server package's own files when run from source. */
export function findServerFiles(): DeployDeps["server"] {
  const candidates = [
    { workerFile: "./server/worker.js", migrationsDir: "./server/migrations" },
    { workerFile: "../../../torq-server/dist/worker.js", migrationsDir: "../../../torq-server/migrations" },
  ].map((c) => ({
    workerFile: fileURLToPath(new URL(c.workerFile, import.meta.url)),
    migrationsDir: fileURLToPath(new URL(c.migrationsDir, import.meta.url)),
  }));
  const found = candidates.find((c) => existsSync(c.workerFile) && existsSync(c.migrationsDir));
  if (!found) throw new CliError("the bundled server (worker.js) is missing; build torq-cli again");
  return found;
}

function failure(step: string, result: RunResult): CliError {
  return new CliError(`${step} failed:\n${(result.stderr || result.stdout).trim()}`);
}

const R2_NOT_ENABLED = /enable R2|R2.*(not|isn't).*enabled|\b10042\b/i;
const WORKER_NOT_FOUND = /does not exist|not found|\b10007\b/i;
const ADMIN_TOKEN_SECRET = "TORQ_ADMIN_TOKEN";

export interface DeployOptions {
  /** Replace the admin token (file and Worker secret) even when one exists. */
  rotateAdminToken?: boolean;
}

/** Whether the Worker already has the admin token secret. `secret list` shows names, never values. */
async function adminSecretExists(run: WranglerRunner, cwd: string): Promise<boolean> {
  const result = await run(["secret", "list", "--format", "json"], { cwd });
  if (result.code !== 0) {
    if (WORKER_NOT_FOUND.test(`${result.stderr}\n${result.stdout}`)) return false;
    throw failure("secret list", result);
  }
  try {
    const secrets = JSON.parse(result.stdout) as { name: string }[];
    return secrets.some((secret) => secret.name === ADMIN_TOKEN_SECRET);
  } catch {
    throw new CliError("secret list --format json did not return JSON");
  }
}

export function infoPlistBlock(config: TorqConfig, server: string, publicKeys: string[]): string {
  return [
    "<key>Torq</key>",
    "<dict>",
    "  <key>Server</key>",
    `  <string>${server}</string>`,
    "  <key>AppId</key>",
    `  <string>${config.appId}</string>`,
    "  <key>Channel</key>",
    `  <string>${config.channel}</string>`,
    "  <key>PublicKeys</key>",
    "  <array>",
    ...publicKeys.map((key) => `    <string>${key}</string>`),
    "  </array>",
    "</dict>",
  ].join("\n");
}

export function androidManifestBlock(config: TorqConfig, server: string, publicKeys: string[]): string {
  return [
    `<meta-data android:name="dev.torq.SERVER" android:value="${server}" />`,
    `<meta-data android:name="dev.torq.APP_ID" android:value="${config.appId}" />`,
    `<meta-data android:name="dev.torq.CHANNEL" android:value="${config.channel}" />`,
    `<meta-data android:name="dev.torq.PUBLIC_KEYS" android:value="${publicKeys.join(",")}" />`,
  ].join("\n");
}

export async function runDeploy(ctx: Context, deps: DeployDeps, options: DeployOptions = {}): Promise<void> {
  const root = findAppRoot(ctx.cwd);
  const config = await readTorqConfig(root);
  const { run } = deps;
  const database = config.workerName;
  const bucket = `${config.workerName}-bundles`;
  const serverDir = join(root, ".torq/server");
  await mkdir(serverDir, { recursive: true });

  ctx.out("Checking the Cloudflare login");
  const who = await run(["whoami"], { cwd: serverDir });
  if (who.code !== 0) throw new CliError(`not logged in to Cloudflare. Run \`bunx ${WRANGLER} login\` first`);

  const listDatabases = async (): Promise<{ name: string; uuid: string }[]> => {
    const result = await run(["d1", "list", "--json"], { cwd: serverDir });
    if (result.code !== 0) throw failure("d1 list", result);
    try {
      return JSON.parse(result.stdout) as { name: string; uuid: string }[];
    } catch {
      throw new CliError(`d1 list --json did not return JSON:\n${result.stdout.trim()}`);
    }
  };
  let existing = (await listDatabases()).find((d) => d.name === database);
  if (!existing) {
    ctx.out(`Creating database ${database}`);
    const created = await run(["d1", "create", database], { cwd: serverDir });
    if (created.code !== 0) throw failure("d1 create", created);
    existing = (await listDatabases()).find((d) => d.name === database);
  }
  if (!existing) throw new CliError(`database ${database} was not found after creating it`);

  const buckets = await run(["r2", "bucket", "list"], { cwd: serverDir });
  if (buckets.code !== 0) throw r2Failure(buckets);
  const bucketPattern = new RegExp(`^name:\\s+${bucket}\\s*$`, "m");
  if (!bucketPattern.test(buckets.stdout)) {
    ctx.out(`Creating bucket ${bucket}`);
    const created = await run(["r2", "bucket", "create", bucket], { cwd: serverDir });
    if (created.code !== 0) throw r2Failure(created);
  }

  await rm(join(serverDir, "migrations"), { recursive: true, force: true });
  await cp(deps.server.workerFile, join(serverDir, "worker.js"));
  await cp(deps.server.migrationsDir, join(serverDir, "migrations"), { recursive: true });
  const wrangler = {
    name: config.workerName,
    main: "worker.js",
    compatibility_date: "2026-11-01",
    d1_databases: [{ binding: "DB", database_name: database, database_id: existing.uuid, migrations_dir: "migrations" }],
    r2_buckets: [{ binding: "BUNDLES", bucket_name: bucket }],
  };
  await Bun.write(join(serverDir, "wrangler.jsonc"), `${JSON.stringify(wrangler, null, 2)}\n`);

  ctx.out("Applying migrations");
  const migrated = await run(["d1", "migrations", "apply", "DB", "--remote"], { cwd: serverDir });
  if (migrated.code !== 0) throw failure("d1 migrations apply", migrated);

  ctx.out("Deploying the Worker");
  const deployed = await run(["deploy"], { cwd: serverDir });
  if (deployed.code !== 0) throw failure("deploy", deployed);
  const url = /https:\/\/\S+\.workers\.dev/.exec(`${deployed.stdout}\n${deployed.stderr}`)?.[0];
  if (!url) throw new CliError(`could not find the workers.dev URL in the deploy output:\n${deployed.stdout.trim()}`);

  const tokenFile = join(root, ".torq/admin-token");
  const rotate = options.rotateAdminToken === true;
  let token = rotate ? null : await findAdminToken(root, ctx);
  if (!rotate) {
    const secretExists = await adminSecretExists(run, serverDir);
    // The server has a token this folder does not know. Replacing it would lock out every other CLI and CI setup.
    if (!token && secretExists) {
      throw new CliError("Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token");
    }
  }
  if (!token) {
    token = randomBytes(32).toString("hex");
    if (!rotate) {
      // Saved before the secret is set, so a failed `secret put` keeps the token for the next run.
      await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
      ctx.out("Created the admin token in .torq/admin-token");
    }
  }
  const secret = await run(["secret", "put", ADMIN_TOKEN_SECRET], { cwd: serverDir, stdin: token });
  if (secret.code !== 0) throw failure("secret put", secret);
  if (rotate) {
    // Saved after the secret is set, so a failed `secret put` leaves the old token in place and in the file.
    await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
    await chmod(tokenFile, 0o600);
    ctx.out("Rotated the admin token. The new one is in .torq/admin-token");
    if (ctx.env.TORQ_ADMIN_TOKEN?.trim()) {
      ctx.out("TORQ_ADMIN_TOKEN is set here and still holds the old token. Update it, or unset it to use the file.");
    }
  }

  const server = url.replace(/\/+$/, "");
  const updated = { ...config, server };
  await writeTorqConfig(root, updated);
  const publicKeys = await readPublicKeys(root);
  ctx.out(`\nServer: ${server}`);
  const keyIds = publicKeys.map((key) => key.split(":")[0]);
  ctx.out(`Public keys in both blocks: ${keyIds.join(", ")} (primary first, then backup).`);
  if (publicKeys.length < 2) ctx.out("Warning: no backup public key found (.torq/backup-public-key.txt); binaries will trust one key only.");
  if (publicKeys.length > 2) ctx.out("Warning: devices verify against at most two keys; remove the extra keys from the blocks.");
  ctx.out("\nAdd this to Info.plist:\n");
  ctx.out(infoPlistBlock(updated, server, publicKeys));
  ctx.out("\nAdd this inside <application> in AndroidManifest.xml:\n");
  ctx.out(androidManifestBlock(updated, server, publicKeys));
}

function r2Failure(result: RunResult): CliError {
  const text = (result.stderr || result.stdout).trim();
  if (R2_NOT_ENABLED.test(text)) {
    return new CliError(
      "R2 is not enabled for this Cloudflare account. Open the Cloudflare dashboard, go to R2 Object Storage, enable it, then run `torq deploy` again.",
    );
  }
  return new CliError(`r2 bucket failed:\n${text}`);
}
