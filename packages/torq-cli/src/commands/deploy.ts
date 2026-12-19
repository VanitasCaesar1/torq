import { randomBytes } from 'node:crypto'
import { chmod, cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  findAdminToken,
  findAppRoot,
  refuseAdminTokenConflict,
  readPublicKeys,
  readTorqConfig,
  writeTorqConfig,
} from '../config'
import { waitForHealth } from '../health'
import { makeServerKey, readServerKeyPub, writeServerKeyPub } from '../keys'
import { stringOption, type ParsedCommand } from '../args'
import type { Context } from '../context'
import { CliError } from '../errors'
import { consoleConfig, consoleDomain, deviceConfig, parseDomain, type WranglerConfigInput } from '../wrangler-config'
import { androidManifestBlock, infoPlistBlock } from '../native-blocks'
import { runDockerDeploy } from './deploy-docker'
import { certifyApp, currentServerKey, printNativeConfig, slotSecret } from './keys'
import { childEnv } from '../ship/env'

export { androidManifestBlock, infoPlistBlock }

export const WRANGLER = 'wrangler@4.170.0'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs `bunx wrangler@4.170.0 <args>`. Injected so tests do not need Cloudflare. */
export type WranglerRunner = (args: string[], options: { cwd: string; stdin?: string }) => Promise<RunResult>

export const runWrangler: WranglerRunner = async (args, { cwd, stdin }) => {
  const child = Bun.spawn(['bunx', WRANGLER, ...args], {
    cwd,
    env: childEnv(process.env),
    stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, stdout, stderr }
}

export interface DeployDeps {
  run: WranglerRunner
  /**
   * The bundled server: both Workers, the console's `assets/` folder, the `migrations/` folder and `bun.js`, the Docker
   * entry that `torq move` starts in this process.
   */
  server: { workerFile: string; consoleFile: string; assetsDir: string; migrationsDir: string; bunFile: string }
}

/** `dist/server` next to the bundled CLI, or the server package's own files when run from source. */
export function findServerFiles(): DeployDeps['server'] {
  const candidates = [
    {
      workerFile: './server/worker.js',
      consoleFile: './server/console.js',
      assetsDir: './server/assets',
      migrationsDir: './server/migrations',
      bunFile: './server/bun.js',
    },
    {
      workerFile: '../../../torq-server/dist/worker.js',
      consoleFile: '../../../torq-server/dist/console.js',
      assetsDir: '../../../torq-server/assets',
      migrationsDir: '../../../torq-server/migrations',
      bunFile: '../../../torq-server/dist/bun.js',
    },
  ].map((c) => ({
    workerFile: fileURLToPath(new URL(c.workerFile, import.meta.url)),
    consoleFile: fileURLToPath(new URL(c.consoleFile, import.meta.url)),
    assetsDir: fileURLToPath(new URL(c.assetsDir, import.meta.url)),
    migrationsDir: fileURLToPath(new URL(c.migrationsDir, import.meta.url)),
    bunFile: fileURLToPath(new URL(c.bunFile, import.meta.url)),
  }))
  const found = candidates.find(
    (c) =>
      existsSync(c.workerFile) &&
      existsSync(c.consoleFile) &&
      existsSync(c.assetsDir) &&
      existsSync(c.migrationsDir) &&
      existsSync(c.bunFile),
  )
  if (!found)
    throw new CliError('the bundled server (worker.js, console.js and bun.js) is missing; build torq-cli again')
  return found
}

export interface DeployOptions {
  /** Serve the device Worker at this host name and the console Worker at `console.<domain>`. */
  domain?: string
  /** Skip the check that stops a deploy from putting older code over a newer server. */
  force?: boolean
  /** Replace the admin token (the file and the secret on both Workers) even when one exists. */
  rotateAdminToken?: boolean
  /** Let the deploy change a custom-domain `server` in torq.json: another domain, or back to workers.dev. */
  moveServer?: boolean
  /** Let the certify step sign with the primary release key when the stored statement was signed with another. */
  newStatementKey?: boolean
}

export function deployOptions(parsed: ParsedCommand): DeployOptions {
  const domain = stringOption(parsed.values.domain)
  return {
    domain: domain === undefined ? undefined : parseDomain(domain),
    force: parsed.values.force === true,
    rotateAdminToken: parsed.values['rotate-admin-token'] === true,
    moveServer: parsed.values['move-server'] === true,
    newStatementKey: parsed.values['new-statement-key'] === true,
  }
}

/**
 * Stops a deploy that would change a custom-domain `server`. Each binary has the server address compiled in, and a
 * device accepts an answer only when the signed statement names that address, so a new address makes every installed
 * build reject every answer. Runs before the deploy changes anything.
 */
function refuseServerMove(
  server: string | null | undefined,
  domain: string | undefined,
  moveServer: boolean | undefined,
) {
  if (!server || moveServer) return
  let host: string
  try {
    host = new URL(server).host
  } catch {
    return
  }
  if (host.endsWith('.workers.dev')) return
  if (domain === undefined) {
    throw new CliError(
      `the server in torq.json is ${host}, a custom domain. Run \`torq deploy --domain ${host}\` to keep it. ` +
        'Moving the server to another address needs new store builds, because each binary has the address compiled in; ' +
        '`--move-server` allows it',
    )
  }
  if (domain !== host) {
    throw new CliError(
      `the server in torq.json is ${host}, but --domain is ${domain}. Installed builds only trust ${host}, ` +
        'so moving the server needs new store builds. Run `torq deploy --domain ' +
        `${host}\` to keep it, or add \`--move-server\` to move it`,
    )
  }
}

/** The highest migration number in a folder of `NNNN_name.sql` files: the schema a server built from it reports. */
async function schemaOf(migrationsDir: string): Promise<number> {
  const numbers = (await readdir(migrationsDir))
    .map((name) => /^(\d+)_.+\.sql$/.exec(name)?.[1])
    .filter((digits): digits is string => digits !== undefined)
    .map(Number)
  return Math.max(0, ...numbers)
}

/**
 * Stops a Cloudflare deploy at an address a Docker server already answers for. After `torq move` the address is Docker's,
 * and a deploy from an old checkout would attach the Custom Domain to Workers and take the name back.
 */
function refuseDockerTarget(server: string, health: unknown): void {
  if ((health as { target?: unknown } | null)?.target !== 'docker') return
  throw new CliError(
    `the server at ${server} runs on Docker (its health says target: docker). A Cloudflare deploy would take the address ` +
      'back from it. If the server was moved to Docker, set "target": "docker" in torq.json and run `torq deploy` for the Docker folder',
  )
}

/**
 * Stops a deploy on a server in moving mode (`torq move export` started it). A normal deploy writes the Workers without
 * `TORQ_MOVING`, which would end the mode and let launches run on a database that is being copied.
 */
function refuseMoving(server: string, health: unknown): void {
  if ((health as { moving?: unknown } | null)?.moving !== true) return
  throw new CliError(
    `the server at ${server} is in moving mode (\`torq move export\` started it), and a deploy would end it while its database is copied. ` +
      'Run `torq move cutover` to finish the move, or `torq move abort` to end moving mode',
  )
}

/** The same refusals for a deploy that skips the downgrade check. An address that does not answer is not refused. */
async function refuseDockerServer(ctx: Context, server: string): Promise<void> {
  let body: unknown
  try {
    const response = await ctx.fetch(`${server}/v1/health`, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) return
    body = await response.json()
  } catch {
    return
  }
  refuseDockerTarget(server, body)
  refuseMoving(server, body)
}

/** The schema of the migrations folder, for the checks that compare it with a deployed server's. */
export { schemaOf as migrationsSchema }

/** What a server that predates the `schema` field in /v1/health counts as. */
const V41_SCHEMA = 2

/**
 * Stops a deploy that would put older code on a newer server. The deployed device Worker's /v1/health reports the
 * schema it was built with; if that is higher than the schema this CLI carries, deploying would run older code against
 * a database that newer code already migrated.
 */
async function refuseDowngrade(
  ctx: Context,
  server: string,
  cliSchema: number,
  /** `torq move` redeploys a server that is in moving mode on purpose. */
  allowMoving = false,
): Promise<void> {
  let body: unknown
  try {
    const response = await ctx.fetch(`${server}/v1/health`)
    if (!response.ok) throw new Error(`the server answered ${response.status}`)
    body = await response.json()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new CliError(
      `could not read ${server}/v1/health to check which server version is deployed (${reason}). ` +
        'Fix the server URL in torq.json, or run `torq deploy --force` to deploy without this check',
    )
  }
  refuseDockerTarget(server, body)
  if (!allowMoving) refuseMoving(server, body)
  const reported = (body as { schema?: unknown } | null)?.schema
  const deployed = typeof reported === 'number' ? reported : V41_SCHEMA
  if (deployed > cliSchema) {
    throw new CliError(
      `the server at ${server} is newer than this torq-cli (its schema is ${deployed}, this CLI carries ${cliSchema}). ` +
        'Update torq-cli, then run `torq deploy` again. `--force` deploys this older code anyway',
    )
  }
}

function failure(step: string, result: RunResult): CliError {
  return new CliError(`${step} failed:\n${(result.stderr || result.stdout).trim()}`)
}

const R2_NOT_ENABLED = /enable R2|R2.*(not|isn't).*enabled|\b10042\b/i
const ADMIN_TOKEN_SECRET = 'TORQ_ADMIN_TOKEN'

/**
 * The names of a Worker's secrets. `secret list` shows names, never values. Both Workers were deployed earlier in the
 * run, so any failure stops the deploy: read as "no secrets", it would replace a token other checkouts use.
 */
async function secretNames(run: WranglerRunner, cwd: string, step: string): Promise<string[]> {
  const result = await run(['secret', 'list', '--format', 'json'], { cwd })
  if (result.code !== 0) throw failure(step, result)
  try {
    return (JSON.parse(result.stdout) as { name: string }[]).map((entry) => entry.name)
  } catch {
    throw new CliError('secret list --format json did not return JSON')
  }
}

const WORKERS_DEV_URL = /https:\/\/\S+\.workers\.dev/

const KEY_CURRENT_SECRET = 'TORQ_SERVER_KEY_CURRENT'

/**
 * Makes sure the device Worker holds a server key (protocol-v2.md, "CLI", `deploy`). With no slot set it creates one in
 * slot A and writes `.torq/server-key.pub`. It never replaces a key that is there: an earlier deploy that stopped
 * halfway gets its `TORQ_SERVER_KEY_CURRENT` set, and a folder that does not hold the public key is stopped. It returns
 * once health reports the key.
 */
async function ensureServerKey(
  ctx: Context,
  run: WranglerRunner,
  root: string,
  serverDir: string,
  server: string,
): Promise<void> {
  const names = await secretNames(run, serverDir, 'secret list')
  const slots = (['A', 'B'] as const).filter((slot) => names.includes(slotSecret(slot)))
  const put = async (name: string, value: string) => {
    const result = await run(['secret', 'put', name], { cwd: serverDir, stdin: value })
    if (result.code !== 0) throw failure(`secret put ${name}`, result)
  }
  if (slots.length === 0) {
    const key = await makeServerKey()
    // The public half is saved first: if the second put fails, the key is on the server and this folder still knows it.
    await writeServerKeyPub(root, key)
    await put(slotSecret('A'), key.secret)
    await put(KEY_CURRENT_SECRET, 'A')
    ctx.out(`Created the server key ${key.keyId} in slot A and wrote .torq/server-key.pub`)
    const seen = await waitForHealth(ctx, server, (h) => h.serverKey === key.line)
    if (seen.serverKey !== key.line) {
      throw new CliError(
        `the server at ${server} does not report the new key yet. Wait a little, then run \`torq keys certify\``,
      )
    }
    return
  }
  if (!names.includes(KEY_CURRENT_SECRET)) {
    if (slots.length === 2) {
      throw new CliError(
        `Both server key slots are set but ${KEY_CURRENT_SECRET} is not. Choose the current one:\n` +
          `  echo A | (cd .torq/server && bunx ${WRANGLER} secret put ${KEY_CURRENT_SECRET})\n` +
          `  echo B | (cd .torq/server && bunx ${WRANGLER} secret put ${KEY_CURRENT_SECRET})`,
      )
    }
    await put(KEY_CURRENT_SECRET, slots[0] as string)
    ctx.out(`Set ${KEY_CURRENT_SECRET} to ${slots[0]}, the only server key slot`)
  }
  const health = await waitForHealth(ctx, server, (h) => Boolean(h.serverKey) || Boolean(h.serverKeyError))
  const reported = currentServerKey(health, server, 'cloudflare')
  const local = await readServerKeyPub(root)
  if (!local || local.line !== reported.line) {
    throw new CliError('Copy .torq/server-key.pub from the repo that deployed this server')
  }
}

/** Copies this CLI's `worker.js`, `migrations/`, `console.js` and `assets/` into the two Worker folders and writes both configs. */
async function stageWorkerFiles(
  deps: Pick<DeployDeps, 'server'>,
  serverDir: string,
  consoleDir: string,
  input: WranglerConfigInput,
): Promise<void> {
  // The old folders go first, so what is deployed is this CLI's code and nothing left from an older one.
  await rm(join(serverDir, 'migrations'), { recursive: true, force: true })
  await cp(deps.server.workerFile, join(serverDir, 'worker.js'))
  await cp(deps.server.migrationsDir, join(serverDir, 'migrations'), { recursive: true })
  await Bun.write(join(serverDir, 'wrangler.jsonc'), `${JSON.stringify(deviceConfig(input), null, 2)}\n`)
  await rm(join(consoleDir, 'assets'), { recursive: true, force: true })
  await cp(deps.server.consoleFile, join(consoleDir, 'console.js'))
  await cp(deps.server.assetsDir, join(consoleDir, 'assets'), { recursive: true })
  await Bun.write(join(consoleDir, 'wrangler.jsonc'), `${JSON.stringify(consoleConfig(input), null, 2)}\n`)
}

/** `wrangler deploy` for the device Worker, then the console Worker, whose DEVICE binding needs the first to exist. */
async function deployBothWorkers(
  ctx: Context,
  run: WranglerRunner,
  serverDir: string,
  consoleDir: string,
  moving = false,
): Promise<{ device: RunResult; console: RunResult }> {
  const suffix = moving ? ' in moving mode' : ''
  ctx.out(`Deploying the device Worker${suffix}`)
  const device = await run(['deploy'], { cwd: serverDir })
  if (device.code !== 0) throw failure('deploy', device)
  ctx.out(`Deploying the console Worker${suffix}`)
  const consoleResult = await run(['deploy'], { cwd: consoleDir })
  if (consoleResult.code !== 0) throw failure('deploy (console)', consoleResult)
  return { device, console: consoleResult }
}

/** `d1_databases[0].database_id` of the device Worker's `wrangler.jsonc`, which `torq deploy` wrote. */
async function deployedDatabaseId(serverDir: string): Promise<string> {
  const file = Bun.file(join(serverDir, 'wrangler.jsonc'))
  if (!(await file.exists())) {
    throw new CliError('.torq/server/wrangler.jsonc not found: the Workers were not deployed from this checkout')
  }
  try {
    const parsed = JSON.parse(await file.text()) as { d1_databases?: { database_id?: unknown }[] }
    const id = parsed.d1_databases?.[0]?.database_id
    if (typeof id === 'string' && id !== '') return id
  } catch {
    // Reported below.
  }
  throw new CliError('.torq/server/wrangler.jsonc does not name a D1 database. Run `torq deploy` to write it again')
}

/**
 * Deploys the two Workers again from this CLI's code, with or without moving mode (move-to-docker.md, "Redeploying the
 * Workers"). It is the deploy step of `runDeploy` and nothing else: no migrations, secrets or certification, and the
 * database, bucket and domain are the ones already deployed. It refuses to put older code over a newer schema.
 */
export async function deployWorkers(
  ctx: Context,
  deps: Pick<DeployDeps, 'run' | 'server'>,
  options: {
    moving: boolean
    /**
     * `abort` after the detach: the name has no Custom Domain until this deploy attaches it, so its health cannot be read
     * (or a resolver's cache still says Docker). The move's own state is what that command acts on.
     */
    skipHealthChecks?: boolean
  },
): Promise<void> {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  const { run } = deps
  const serverDir = join(root, '.torq/server')
  const consoleDir = join(root, '.torq/console')
  if (options.skipHealthChecks !== true) {
    await refuseDowngrade(ctx, config.server, await schemaOf(deps.server.migrationsDir), true)
  }
  const input = {
    workerName: config.workerName,
    databaseName: config.workerName,
    databaseId: await deployedDatabaseId(serverDir),
    bucketName: `${config.workerName}-bundles`,
    domain: new URL(config.server).host,
    moving: options.moving,
  }
  await mkdir(consoleDir, { recursive: true })
  await stageWorkerFiles(deps, serverDir, consoleDir, input)
  await deployBothWorkers(ctx, run, serverDir, consoleDir, options.moving)
}

/**
 * `deps` may be a function so that a Docker deploy, which needs no bundled Workers, never looks for them.
 */
export async function runDeploy(
  ctx: Context,
  depsOrLoad: DeployDeps | (() => DeployDeps),
  options: DeployOptions = {},
): Promise<void> {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  if (config.target === 'docker') return runDockerDeploy(ctx, options)
  if (!options.rotateAdminToken) await refuseAdminTokenConflict(root, ctx)
  const deps = typeof depsOrLoad === 'function' ? depsOrLoad() : depsOrLoad
  const { run } = deps
  const { domain } = options
  const database = config.workerName
  const bucket = `${config.workerName}-bundles`
  const serverDir = join(root, '.torq/server')
  const consoleDir = join(root, '.torq/console')

  refuseServerMove(config.server, domain, options.moveServer)

  if (options.force) {
    ctx.out('Skipping the check for a newer deployed server (--force)')
    if (config.server) await refuseDockerServer(ctx, config.server)
  } else if (config.server) {
    await refuseDowngrade(ctx, config.server, await schemaOf(deps.server.migrationsDir))
  }

  await mkdir(serverDir, { recursive: true })
  await mkdir(consoleDir, { recursive: true })

  ctx.out('Checking the Cloudflare login')
  const who = await run(['whoami'], { cwd: serverDir })
  if (who.code !== 0) throw new CliError(`not logged in to Cloudflare. Run \`bunx ${WRANGLER} login\` first`)

  const listDatabases = async (): Promise<{ name: string; uuid: string }[]> => {
    const result = await run(['d1', 'list', '--json'], { cwd: serverDir })
    if (result.code !== 0) throw failure('d1 list', result)
    try {
      return JSON.parse(result.stdout) as { name: string; uuid: string }[]
    } catch {
      throw new CliError(`d1 list --json did not return JSON:\n${result.stdout.trim()}`)
    }
  }
  let existing = (await listDatabases()).find((d) => d.name === database)
  if (!existing) {
    ctx.out(`Creating database ${database}`)
    const created = await run(['d1', 'create', database], { cwd: serverDir })
    if (created.code !== 0) throw failure('d1 create', created)
    existing = (await listDatabases()).find((d) => d.name === database)
  }
  if (!existing) throw new CliError(`database ${database} was not found after creating it`)

  const buckets = await run(['r2', 'bucket', 'list'], { cwd: serverDir })
  if (buckets.code !== 0) throw r2Failure(buckets)
  const bucketPattern = new RegExp(`^name:\\s+${bucket}\\s*$`, 'm')
  if (!bucketPattern.test(buckets.stdout)) {
    ctx.out(`Creating bucket ${bucket}`)
    const created = await run(['r2', 'bucket', 'create', bucket], { cwd: serverDir })
    if (created.code !== 0) throw r2Failure(created)
  }

  // `.torq/server` holds the device Worker and the migrations; `.torq/console` holds the console Worker and its files.
  const input = {
    workerName: config.workerName,
    databaseName: database,
    databaseId: existing.uuid,
    bucketName: bucket,
    domain,
  }
  await stageWorkerFiles(deps, serverDir, consoleDir, input)

  ctx.out('Applying migrations')
  const migrated = await run(['d1', 'migrations', 'apply', 'DB', '--remote'], { cwd: serverDir })
  if (migrated.code !== 0) throw failure('d1 migrations apply', migrated)

  const { device: deployed, console: consoleDeployed } = await deployBothWorkers(ctx, run, serverDir, consoleDir)

  let server: string
  let consoleUrl: string
  if (domain) {
    server = `https://${domain}`
    consoleUrl = `https://${consoleDomain(domain)}`
  } else {
    const urlOf = (result: RunResult, which: string): string => {
      const url = WORKERS_DEV_URL.exec(`${result.stdout}\n${result.stderr}`)?.[0]
      if (!url) {
        throw new CliError(`could not find the workers.dev URL in the ${which} deploy output:\n${result.stdout.trim()}`)
      }
      return url.replace(/\/+$/, '')
    }
    server = urlOf(deployed, 'device Worker')
    consoleUrl = urlOf(consoleDeployed, 'console Worker')
  }

  // The console's secret names are read once, before any secret is set: they say whether the admin token already
  // exists and whether TORQ_AUTH_SECRET still has to be created.
  const consoleSecrets = await secretNames(run, consoleDir, 'secret list (console)')

  const tokenFile = join(root, '.torq/admin-token')
  const rotate = options.rotateAdminToken === true
  let token = rotate ? null : await findAdminToken(root, ctx)
  if (!rotate && !token) {
    // Either Worker may already hold a token this folder does not know. Replacing it would lock out every other
    // checkout and CI setup that uses it, so the deploy stops instead.
    const deviceHasIt = async () => (await secretNames(run, serverDir, 'secret list')).includes(ADMIN_TOKEN_SECRET)
    if (consoleSecrets.includes(ADMIN_TOKEN_SECRET) || (await deviceHasIt())) {
      throw new CliError(
        'Copy .torq/admin-token from the repo that deployed this server, or run with --rotate-admin-token',
      )
    }
  }
  const saveToken = async (value: string) => {
    await writeFile(tokenFile, `${value}\n`, { mode: 0o600 })
    await chmod(tokenFile, 0o600)
  }
  if (!token) {
    token = randomBytes(32).toString('hex')
    if (!rotate) {
      // Saved before the secrets are set, so a failed `secret put` keeps the token for the next run.
      await saveToken(token)
      ctx.out('Created the admin token in .torq/admin-token')
    }
  }
  const secret = await run(['secret', 'put', ADMIN_TOKEN_SECRET], { cwd: serverDir, stdin: token })
  if (secret.code !== 0) throw failure('secret put', secret)
  // A rotation saves the file once the first Worker has the new token: that Worker no longer accepts the old one, and
  // a failed first put leaves the old token in the file and on both Workers.
  if (rotate) await saveToken(token)
  const consoleSecret = await run(['secret', 'put', ADMIN_TOKEN_SECRET], { cwd: consoleDir, stdin: token })
  if (consoleSecret.code !== 0) {
    const error = failure('secret put (console)', consoleSecret)
    if (!rotate) throw error
    throw new CliError(
      `${error.message}\nThe device Worker has the new token, which is saved in .torq/admin-token. ` +
        'Run `torq deploy` again to set it on the console Worker',
    )
  }
  if (rotate) {
    ctx.out('Rotated the admin token on both Workers. The new one is in .torq/admin-token')
    if (ctx.env.TORQ_ADMIN_TOKEN?.trim()) {
      ctx.out('TORQ_ADMIN_TOKEN is set here and still holds the old token. Update it, or unset it to use the file.')
    }
  }

  // TORQ_AUTH_SECRET is created once and never leaves Cloudflare: replacing it would end every member's session.
  if (!consoleSecrets.includes('TORQ_AUTH_SECRET')) {
    const created = await run(['secret', 'put', 'TORQ_AUTH_SECRET'], {
      cwd: consoleDir,
      stdin: randomBytes(32).toString('base64url'),
    })
    if (created.code !== 0) throw failure('secret put TORQ_AUTH_SECRET', created)
  }

  await ensureServerKey(ctx, run, root, serverDir, server)

  // An app set up before 0.2 has no `signedAnswers`: it gets `true`. An explicit `false` is an opt-out that stays.
  const signedAnswers = config.signedAnswers ?? true
  const saved = { ...config, server, console: consoleUrl, signedAnswers }
  await writeTorqConfig(root, saved)
  const updated = await certifyApp(ctx, { wrangler: run }, root, saved, {
    newStatementKey: options.newStatementKey,
  })
  const publicKeys = await readPublicKeys(root)
  ctx.out(`\nServer: ${server}`)
  ctx.out(`Console: ${consoleUrl}`)
  // No call the CLI can make says whether the console has an owner without side effects, and a claim after the first is
  // refused, so the line says so instead of asking.
  ctx.out('If no one owns the console yet, run `torq console claim` to set the owner.')
  const keyIds = publicKeys.map((key) => key.split(':')[0])
  ctx.out(`Public keys in both blocks: ${keyIds.join(', ')} (primary first, then backup).`)
  if (publicKeys.length < 2)
    ctx.out('Warning: no backup public key found (.torq/backup-public-key.txt); binaries will trust one key only.')
  if (signedAnswers) {
    if (config.signedAnswers === undefined) ctx.out('Set "signedAnswers": true in torq.json.')
    ctx.out(
      "Devices check the server's answers only after a store build with the native config below (SignedAnswers and MinStatementSeq). " +
        'Older builds keep working as they are.',
    )
  } else {
    ctx.out('"signedAnswers" is false in torq.json, so the native config below leaves launch answers unchecked.')
  }
  await printNativeConfig(ctx, root, updated, server)
}

function r2Failure(result: RunResult): CliError {
  const text = (result.stderr || result.stdout).trim()
  if (R2_NOT_ENABLED.test(text)) {
    return new CliError(
      'R2 is not enabled for this Cloudflare account. Open the Cloudflare dashboard, go to R2 Object Storage, enable it, then run `torq deploy` again.',
    )
  }
  return new CliError(`r2 bucket failed:\n${text}`)
}
