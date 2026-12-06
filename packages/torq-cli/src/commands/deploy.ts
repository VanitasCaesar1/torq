import { randomBytes } from "node:crypto";
import { chmod, cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findAdminToken,
  findAppRoot,
  readPublicKeys,
  readTorqConfig,
  writeTorqConfig,
  type TorqConfig,
} from "../config";
import { stringOption, type ParsedCommand } from "../args";
import type { Context } from "../context";
import { CliError } from "../errors";
import { consoleConfig, consoleDomain, deviceConfig, parseDomain } from "../wrangler-config";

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
  /** The bundled server: both Workers, the console's `assets/` folder and the `migrations/` folder. */
  server: { workerFile: string; consoleFile: string; assetsDir: string; migrationsDir: string };
}

/** `dist/server` next to the bundled CLI, or the server package's own files when run from source. */
export function findServerFiles(): DeployDeps["server"] {
  const candidates = [
    {
      workerFile: "./server/worker.js",
      consoleFile: "./server/console.js",
      assetsDir: "./server/assets",
      migrationsDir: "./server/migrations",
    },
    {
      workerFile: "../../../torq-server/dist/worker.js",
      consoleFile: "../../../torq-server/dist/console.js",
      assetsDir: "../../../torq-server/assets",
      migrationsDir: "../../../torq-server/migrations",
    },
  ].map((c) => ({
    workerFile: fileURLToPath(new URL(c.workerFile, import.meta.url)),
    consoleFile: fileURLToPath(new URL(c.consoleFile, import.meta.url)),
    assetsDir: fileURLToPath(new URL(c.assetsDir, import.meta.url)),
    migrationsDir: fileURLToPath(new URL(c.migrationsDir, import.meta.url)),
  }));
  const found = candidates.find(
    (c) =>
      existsSync(c.workerFile) && existsSync(c.consoleFile) && existsSync(c.assetsDir) && existsSync(c.migrationsDir),
  );
  if (!found) throw new CliError("the bundled server (worker.js and console.js) is missing; build torq-cli again");
  return found;
}

export interface DeployOptions {
  /** Serve the device Worker at this host name and the console Worker at `console.<domain>`. */
  domain?: string;
  /** Skip the check that stops a deploy from putting older code over a newer server. */
  force?: boolean;
  /** Replace the admin token (the file and the secret on both Workers) even when one exists. */
  rotateAdminToken?: boolean;
}

export function deployOptions(parsed: ParsedCommand): DeployOptions {
  const domain = stringOption(parsed.values.domain);
  return {
    domain: domain === undefined ? undefined : parseDomain(domain),
    force: parsed.values.force === true,
    rotateAdminToken: parsed.values["rotate-admin-token"] === true,
  };
}

/** The highest migration number in a folder of `NNNN_name.sql` files: the schema a server built from it reports. */
async function schemaOf(migrationsDir: string): Promise<number> {
  const numbers = (await readdir(migrationsDir))
    .map((name) => /^(\d+)_.+\.sql$/.exec(name)?.[1])
    .filter((digits): digits is string => digits !== undefined)
    .map(Number);
  return Math.max(0, ...numbers);
}

/** What a server that predates the `schema` field in /v1/health counts as. */
const V41_SCHEMA = 2;

/**
 * Stops a deploy that would put older code on a newer server. The deployed device Worker's /v1/health reports the
 * schema it was built with; if that is higher than the schema this CLI carries, deploying would run older code against
 * a database that newer code already migrated.
 */
async function refuseDowngrade(ctx: Context, server: string, cliSchema: number): Promise<void> {
  let body: unknown;
  try {
    const response = await ctx.fetch(`${server}/v1/health`);
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    body = await response.json();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `could not read ${server}/v1/health to check which server version is deployed (${reason}). ` +
        "Fix the server URL in torq.json, or run `torq deploy --force` to deploy without this check",
    );
  }
  const reported = (body as { schema?: unknown } | null)?.schema;
  const deployed = typeof reported === "number" ? reported : V41_SCHEMA;
  if (deployed > cliSchema) {
    throw new CliError(
      `the server at ${server} is newer than this torq-cli (its schema is ${deployed}, this CLI carries ${cliSchema}). ` +
        "Update torq-cli, then run `torq deploy` again. `--force` deploys this older code anyway",
    );
  }
}

function failure(step: string, result: RunResult): CliError {
  return new CliError(`${step} failed:\n${(result.stderr || result.stdout).trim()}`);
}

const R2_NOT_ENABLED = /enable R2|R2.*(not|isn't).*enabled|\b10042\b/i;
const ADMIN_TOKEN_SECRET = "TORQ_ADMIN_TOKEN";

/**
 * The names of a Worker's secrets. `secret list` shows names, never values. Both Workers were deployed earlier in the
 * run, so any failure stops the deploy: read as "no secrets", it would replace a token other checkouts use.
 */
async function secretNames(run: WranglerRunner, cwd: string, step: string): Promise<string[]> {
  const result = await run(["secret", "list", "--format", "json"], { cwd });
  if (result.code !== 0) throw failure(step, result);
  try {
    return (JSON.parse(result.stdout) as { name: string }[]).map((entry) => entry.name);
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

const WORKERS_DEV_URL = /https:\/\/\S+\.workers\.dev/;

export async function runDeploy(ctx: Context, deps: DeployDeps, options: DeployOptions = {}): Promise<void> {
  const root = findAppRoot(ctx.cwd);
  const config = await readTorqConfig(root);
  const { run } = deps;
  const { domain } = options;
  const database = config.workerName;
  const bucket = `${config.workerName}-bundles`;
  const serverDir = join(root, ".torq/server");
  const consoleDir = join(root, ".torq/console");

  if (options.force) {
    ctx.out("Skipping the check for a newer deployed server (--force)");
  } else if (config.server) {
    await refuseDowngrade(ctx, config.server, await schemaOf(deps.server.migrationsDir));
  }

  await mkdir(serverDir, { recursive: true });
  await mkdir(consoleDir, { recursive: true });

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

  // `.torq/server` holds the device Worker and the migrations; `.torq/console` holds the console Worker and its files.
  const input = {
    workerName: config.workerName,
    databaseName: database,
    databaseId: existing.uuid,
    bucketName: bucket,
    domain,
  };
  await rm(join(serverDir, "migrations"), { recursive: true, force: true });
  await cp(deps.server.workerFile, join(serverDir, "worker.js"));
  await cp(deps.server.migrationsDir, join(serverDir, "migrations"), { recursive: true });
  await Bun.write(join(serverDir, "wrangler.jsonc"), `${JSON.stringify(deviceConfig(input), null, 2)}\n`);
  await rm(join(consoleDir, "assets"), { recursive: true, force: true });
  await cp(deps.server.consoleFile, join(consoleDir, "console.js"));
  await cp(deps.server.assetsDir, join(consoleDir, "assets"), { recursive: true });
  await Bun.write(join(consoleDir, "wrangler.jsonc"), `${JSON.stringify(consoleConfig(input), null, 2)}\n`);

  ctx.out("Applying migrations");
  const migrated = await run(["d1", "migrations", "apply", "DB", "--remote"], { cwd: serverDir });
  if (migrated.code !== 0) throw failure("d1 migrations apply", migrated);

  // The device Worker goes first: the console Worker's DEVICE binding needs it to exist.
  ctx.out("Deploying the device Worker");
  const deployed = await run(["deploy"], { cwd: serverDir });
  if (deployed.code !== 0) throw failure("deploy", deployed);
  ctx.out("Deploying the console Worker");
  const consoleDeployed = await run(["deploy"], { cwd: consoleDir });
  if (consoleDeployed.code !== 0) throw failure("deploy (console)", consoleDeployed);

  let server: string;
  let consoleUrl: string;
  if (domain) {
    server = `https://${domain}`;
    consoleUrl = `https://${consoleDomain(domain)}`;
  } else {
    const urlOf = (result: RunResult, which: string): string => {
      const url = WORKERS_DEV_URL.exec(`${result.stdout}\n${result.stderr}`)?.[0];
      if (!url) {
        throw new CliError(`could not find the workers.dev URL in the ${which} deploy output:\n${result.stdout.trim()}`);
      }
      return url.replace(/\/+$/, "");
    };
    server = urlOf(deployed, "device Worker");
    consoleUrl = urlOf(consoleDeployed, "console Worker");
  }

  // The console's secret names are read once, before any secret is set: they say whether the admin token already
  // exists and whether TORQ_AUTH_SECRET still has to be created.
  const consoleSecrets = await secretNames(run, consoleDir, "secret list (console)");

  const tokenFile = join(root, ".torq/admin-token");
  const rotate = options.rotateAdminToken === true;
  let token = rotate ? null : await findAdminToken(root, ctx);
  if (!rotate && !token) {
    // Either Worker may already hold a token this folder does not know. Replacing it would lock out every other
    // checkout and CI setup that uses it, so the deploy stops instead.
    const deviceHasIt = async () => (await secretNames(run, serverDir, "secret list")).includes(ADMIN_TOKEN_SECRET);
    if (consoleSecrets.includes(ADMIN_TOKEN_SECRET) || (await deviceHasIt())) {
      throw new CliError(
        "Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token",
      );
    }
  }
  const saveToken = async (value: string) => {
    await writeFile(tokenFile, `${value}\n`, { mode: 0o600 });
    await chmod(tokenFile, 0o600);
  };
  if (!token) {
    token = randomBytes(32).toString("hex");
    if (!rotate) {
      // Saved before the secrets are set, so a failed `secret put` keeps the token for the next run.
      await saveToken(token);
      ctx.out("Created the admin token in .torq/admin-token");
    }
  }
  const secret = await run(["secret", "put", ADMIN_TOKEN_SECRET], { cwd: serverDir, stdin: token });
  if (secret.code !== 0) throw failure("secret put", secret);
  // A rotation saves the file once the first Worker has the new token: that Worker no longer accepts the old one, and
  // a failed first put leaves the old token in the file and on both Workers.
  if (rotate) await saveToken(token);
  const consoleSecret = await run(["secret", "put", ADMIN_TOKEN_SECRET], { cwd: consoleDir, stdin: token });
  if (consoleSecret.code !== 0) {
    const error = failure("secret put (console)", consoleSecret);
    if (!rotate) throw error;
    throw new CliError(
      `${error.message}\nThe device Worker has the new token, which is saved in .torq/admin-token. ` +
        "Run `torq deploy` again to set it on the console Worker",
    );
  }
  if (rotate) {
    ctx.out("Rotated the admin token on both Workers. The new one is in .torq/admin-token");
    if (ctx.env.TORQ_ADMIN_TOKEN?.trim()) {
      ctx.out("TORQ_ADMIN_TOKEN is set here and still holds the old token. Update it, or unset it to use the file.");
    }
  }

  // TORQ_AUTH_SECRET is created once and never leaves Cloudflare: replacing it would end every member's session.
  if (!consoleSecrets.includes("TORQ_AUTH_SECRET")) {
    const created = await run(["secret", "put", "TORQ_AUTH_SECRET"], {
      cwd: consoleDir,
      stdin: randomBytes(32).toString("base64url"),
    });
    if (created.code !== 0) throw failure("secret put TORQ_AUTH_SECRET", created);
  }

  const updated = { ...config, server, console: consoleUrl };
  await writeTorqConfig(root, updated);
  const publicKeys = await readPublicKeys(root);
  ctx.out(`\nServer: ${server}`);
  ctx.out(`Console: ${consoleUrl}`);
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
