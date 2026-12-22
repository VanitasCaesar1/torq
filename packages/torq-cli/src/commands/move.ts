// `torq move` (move-to-docker.md, PR M2): moves a live custom-domain Cloudflare server to Docker at the same address.
// Six commands share one state file, `.torq/move/state.json`, and every one can be run again after a stop.
//
//   prepare   checks, makes K2 and the statements, writes the Docker folder, stages the objects. Changes nothing on Cloudflare.
//   sign      signs another app's statements, offline, in that app's checkout.
//   export    starts moving mode, exports D1, builds and checks torq.db.
//   cutover   moves DNS to the host, deletes the Workers, switches this checkout to Docker.
//   abort     undoes the move before cutover finishes.
//   finish    prints the commands that delete D1 and R2 once the rollback window has passed.
import { randomBytes } from 'node:crypto'
import { chmod, cp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { isIP } from 'node:net'
import { resolve4, resolve6 } from 'node:dns/promises'
import { join, resolve as resolvePath } from 'node:path'
import { AdminApi } from '../api'
import { stringOption, type ParsedCommand } from '../args'
import {
  findAppRoot,
  readAdminTokenOnly,
  readPublicKeys,
  readTorqConfig,
  writeTorqConfig,
  type TorqConfig,
} from '../config'
import type { Context } from '../context'
import {
  caddyfile,
  cliVersion,
  composeYaml,
  dockerCopyCommands,
  DOCKER_DIR,
  envFile,
  parseEnvFile,
  parseServerUrl,
  setEnvValues,
} from '../docker'
import { CliError } from '../errors'
import { readHealth } from '../health'
import {
  makeServerKey,
  nextStatementSeq,
  parseServerKeyLine,
  readServerKeyPub,
  serverKeyPubOfSecret,
  signServerStatement,
  writeServerKeyPub,
  type ServerKeyPub,
} from '../keys'
import {
  deployWorkers,
  findServerFiles,
  migrationsSchema,
  runWrangler,
  type DeployDeps,
  type WranglerRunner,
} from './deploy'
import { currentServerKey } from './keys'
import { CloudflareApi } from './move-cloudflare'
import {
  activeRamps,
  buildDatabase,
  compareRowCounts,
  d1Query,
  d1Size,
  exportEstimate,
  removeDatabase,
  signedBinaryApps,
  unfinishedChecksSql,
} from './move-d1'
import {
  MOVE_DIR,
  movePaths,
  parseSignInput,
  parseStatementsFile,
  readState,
  requireState,
  writeMoveFile,
  writeState,
  type KeyRef,
  type MoveState,
  type SignInput,
  type StatementsFile,
} from './move-files'
import { listStaged, realObjectStore, stageObjects, type ObjectStore, type R2Credentials } from './move-objects'
import {
  cleanDataFolder,
  exists,
  importStatements,
  realStartServer,
  verifyDatabase,
  type StartServer,
} from './move-server'

export interface MoveDeps {
  run: WranglerRunner
  server: DeployDeps['server']
  /** The bucket, opened with the credentials typed at the prompt. */
  r2: (credentials: R2Credentials) => ObjectStore
  /** Starts the Docker entry in this process (sections 2 and 5). */
  startServer: StartServer
  now: () => Date
  sleep: (ms: number) => Promise<void>
  /** The addresses a name resolves to, IPv4 and IPv6: what `cutover` waits on. */
  resolve: (host: string) => Promise<string[]>
  /** The version of this CLI, the Workers it must match and the image tag. Tests set it; the default is the build's. */
  version?: string
}

export function realMoveDeps(): MoveDeps {
  return {
    run: runWrangler,
    server: findServerFiles(),
    r2: realObjectStore,
    startServer: realStartServer,
    now: () => new Date(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    resolve: async (host) => [
      ...(await resolve4(host).catch(() => [] as string[])),
      ...(await resolve6(host).catch(() => [] as string[])),
    ],
  }
}

/** Proposed limit for moving mode (Limits): the CLI warns past it. */
const MOVING_LIMIT_MS = 2 * 60 * 60_000
/** Rollback window after cut-over (MD10). */
const ROLLBACK_WINDOW_MS = 7 * 24 * 60 * 60_000
/** Longer than a launch's 10-second device timeout, so a request begun on the old version has ended. */
const SETTLE_MS = 30_000
/** Checks, 5 s apart, for the Custom Domain's record to go after the detach: 30 s in all. */
const DETACH_RECORD_TRIES = 6
const PLATFORMS = ['ios', 'android'] as const

export async function runMove(ctx: Context, parsed: ParsedCommand, deps: MoveDeps): Promise<void> {
  switch (parsed.subcommand) {
    case 'prepare':
      return runPrepare(ctx, parsed, deps)
    case 'export':
      return runExport(ctx, parsed, deps)
    case 'cutover':
      return runCutover(ctx, parsed, deps)
    case 'abort':
      return runAbort(ctx, parsed, deps)
    case 'finish':
      return runFinish(ctx, parsed, deps)
    case 'sign':
      return runSign(ctx, parsed, deps)
    default:
      throw new CliError('expected a subcommand. Usage: torq move <prepare|export|cutover|abort|finish|sign>')
  }
}

// ---- Shared pieces -----------------------------------------------------------------------------------------------

/** What each command needs of the checkout: its root, `torq.json` and the server's address. */
async function openCheckout(ctx: Context) {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  return { root, config, paths: movePaths(root), serverDir: join(root, '.torq/server') }
}

/** The host of a server address. */
const hostOf = (url: string): string => new URL(url).hostname

/** The message for a `workers.dev` server (CUJ 2). */
function workersDevMessage(host: string): string {
  return (
    `${host} is a workers.dev address, which belongs to Cloudflare and can never point at another host, so this server cannot move ` +
    'and nothing was changed. The route to Docker is a fresh Docker deployment at a new address (`torq init --target docker`) ' +
    'and new store builds; see the "Move a server to Docker" page of the docs'
  )
}

async function saveState(root: string, state: MoveState, patch: Partial<MoveState> = {}): Promise<MoveState> {
  const next = { ...state, ...patch }
  await writeState(root, next)
  return next
}

/** Prints a warning when moving mode has run past its limit. */
function warnIfLong(ctx: Context, state: MoveState, now: Date): void {
  if (state.movingSince === null) return
  const hours = (now.getTime() - new Date(state.movingSince).getTime()) / 3_600_000
  if (hours * 3_600_000 > MOVING_LIMIT_MS) {
    ctx.out(
      `Warning: moving mode has lasted ${hours.toFixed(1)} hours, past the limit of 2. No device gets an update meanwhile. ` +
        '`torq move abort` ends it.',
    )
  }
}

/** The account id: `--account-id`, `CLOUDFLARE_ACCOUNT_ID`, the one `prepare` kept, then a prompt. */
async function accountIdFor(ctx: Context, parsed: ParsedCommand, state: MoveState | null): Promise<string> {
  let id = stringOption(parsed.values['account-id']) ?? ctx.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? state?.accountId ?? ''
  if (id === '') {
    const instead = 'Pass --account-id or set CLOUDFLARE_ACCOUNT_ID instead'
    id = (await ctx.readSecret('Cloudflare account id: ', instead)).trim()
  }
  if (!/^[0-9a-f]{32}$/i.test(id)) throw new CliError('the Cloudflare account id is 32 hexadecimal characters')
  return id
}

/** A secret typed at a prompt: held in memory and registered with the output masker, never written. */
async function ask(ctx: Context, prompt: string): Promise<string> {
  const value = (await ctx.readSecret(prompt, 'Run this command in a terminal, which asks for it')).trim()
  if (value === '') throw new CliError('nothing was typed')
  ctx.registerSecret?.(value)
  return value
}

/** The R2 access key id and secret, in that order (`prepare` and `export`). */
async function openBucket(ctx: Context, deps: MoveDeps, config: TorqConfig, accountId: string): Promise<ObjectStore> {
  const accessKeyId = await ask(ctx, 'R2 access key id (read-only token): ')
  const secretAccessKey = await ask(ctx, 'R2 secret access key: ')
  return deps.r2({ accountId, bucket: `${config.workerName}-bundles`, accessKeyId, secretAccessKey })
}

async function stage(ctx: Context, store: ObjectStore, root: string): Promise<void> {
  ctx.out('Copying the R2 objects that are not staged yet')
  const result = await stageObjects(store, movePaths(root).objects, (line) => ctx.out(line))
  ctx.out(`Objects: ${result.downloaded} copied, ${result.present} already staged`)
  if (result.removed > 0)
    ctx.out(`Objects: ${result.removed} removed from the folder, deleted from R2 since the last run`)
  for (const { key, reason } of result.skipped) ctx.out(`Warning: left out ${key}: ${reason}`)
}

function keyRef(key: ServerKeyPub): KeyRef {
  return { keyId: key.keyId, publicKey: key.spki }
}

function keyOfRef(ref: KeyRef): ServerKeyPub {
  return { keyId: ref.keyId, spki: ref.publicKey, line: `${ref.keyId}:${ref.publicKey}` }
}

/**
 * Signs the two statements of one app: one naming K2 with `seq`, and one naming K1 with `seq + 1`, which `abort` keeps.
 * Both are signed with the release key that signed the stored statement (and refuse when it is gone, unless
 * `--new-statement-key`), as `torq keys certify` does.
 */
async function signAppStatements(
  ctx: Context,
  root: string,
  input: {
    appId: string
    server: string
    k1: ServerKeyPub
    k2: ServerKeyPub
    seq: number
    storedSignerKeyId?: string | null
  },
  newStatementKey: boolean,
): Promise<StatementsFile> {
  const sign = async (key: ServerKeyPub, seq: number) => ({
    seq,
    statement: await signServerStatement(root, ctx, {
      appId: input.appId,
      server: input.server,
      key,
      seq,
      storedSignerKeyId: input.storedSignerKeyId ?? undefined,
      newStatementKey,
    }),
  })
  const k2 = await sign(input.k2, input.seq)
  const abort = await sign(input.k1, input.seq + 1)
  return {
    version: 1,
    appId: input.appId,
    signerKeyId: k2.statement.signature.slice(0, k2.statement.signature.indexOf('.')),
    releasePublicKeys: await readPublicKeys(root),
    k2,
    abort,
  }
}

async function readStatements(root: string, appId: string): Promise<StatementsFile | null> {
  const path = movePaths(root).statements(appId)
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  return parseStatementsFile(await file.text(), `statements/${appId}.json`)
}

function bothHealthUrls(state: MoveState): string[] {
  return [state.server, state.console]
}

/** Polls the health of both Workers until `done` holds for each; 5 seconds apart, up to 5 minutes. */
async function waitForWorkers(
  ctx: Context,
  deps: MoveDeps,
  state: MoveState,
  done: (health: Awaited<ReturnType<typeof readHealth>>) => boolean,
  what: string,
): Promise<void> {
  for (const url of bothHealthUrls(state)) {
    let seen = false
    for (let attempt = 0; attempt < 60 && !seen; attempt += 1) {
      try {
        seen = done(await readHealth(ctx, url))
      } catch {
        seen = false
      }
      if (!seen) await deps.sleep(5000)
    }
    if (!seen)
      throw new CliError(`${url}/v1/health does not report ${what} after 5 minutes. Run the command again in a moment`)
  }
}

// ---- prepare -----------------------------------------------------------------------------------------------------

async function runPrepare(ctx: Context, parsed: ParsedCommand, deps: MoveDeps): Promise<void> {
  const { root, config, paths, serverDir } = await openCheckout(ctx)
  const newStatementKey = parsed.values['new-statement-key'] === true
  const previousState = await readState(root)
  if (previousState?.cutoverAt) {
    throw new CliError('this server was already cut over to Docker. Rollback after cut-over is manual: see the docs')
  }
  if (previousState?.movingSince) {
    throw new CliError(
      'the Workers are in moving mode (state.json has movingSince). Run `torq move export` to go on, or `torq move abort`',
    )
  }

  // Every check passes before anything is written.
  if (config.target === 'docker')
    throw new CliError('torq.json says "target": "docker", so there is nothing on Cloudflare to move')
  if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  const host = hostOf(config.server)
  if (host.endsWith('.workers.dev')) throw new CliError(workersDevMessage(host))
  if (!(await exists(join(serverDir, 'wrangler.jsonc')))) {
    throw new CliError(
      'this checkout did not deploy the Workers (.torq/server/wrangler.jsonc is missing). Run `torq move` from the checkout that ran `torq deploy`',
    )
  }
  const version = deps.version ?? cliVersion()
  const health = await readHealth(ctx, config.server)
  if (health.target === 'docker') throw new CliError(`the server at ${config.server} already runs on Docker`)
  if (health.moving === true) {
    throw new CliError(
      `the server at ${config.server} is in moving mode already, but this checkout has no move in progress. Run \`torq move abort\``,
    )
  }
  const cliSchema = await migrationsSchema(deps.server.migrationsDir)
  const deployedSchema = health.schema ?? 2
  if (deployedSchema !== cliSchema || (version !== 'dev' && health.version !== version)) {
    throw new CliError(
      `the Workers are version ${health.version} (schema ${deployedSchema}) and this torq-cli is ${version} (schema ${cliSchema}). ` +
        'The CLI, the Workers and the Docker image must be one version: run `torq deploy` first, or install the matching torq-cli',
    )
  }
  const k1 = currentServerKey(health, config.server, 'cloudflare')
  const localK1 = await readServerKeyPub(root)
  if (!localK1 || localK1.line !== k1.line) {
    throw new CliError(
      '.torq/server-key.pub is missing or is not the current server key. Copy it from the repo that deployed this server',
    )
  }
  const api = new AdminApi(config.server, await readAdminTokenOnly(root, ctx), ctx.fetch)
  const rows = await api.serverStatements() // fails when the admin token does not work
  const who = await deps.run(['whoami'], { cwd: serverDir })
  if (who.code !== 0) throw new CliError('wrangler is not logged in to Cloudflare. Run `bunx wrangler login` first')
  const ramps = await activeRamps(deps.run, serverDir)
  if (ramps.length > 0) {
    throw new CliError(
      `a ramp is running: ${ramps.join('; ')}. A moving server runs no ramp step, so pause the release first ` +
        '(`torq rollout <release> --pause`) and resume it after cut-over',
    )
  }
  const consoleUrl = config.console ?? `https://console.${host}`
  const consoleSite = parseServerUrl(consoleUrl)
  const origin = parseServerUrl(config.server).origin

  // Which apps have a signed-answer build: only they need a statement for K2.
  const signed: string[] = []
  const skipped: string[] = []
  for (const appId of new Set([...rows.map((row) => row.appId), config.appId])) {
    let has = false
    for (const platform of PLATFORMS) {
      if ((await api.binaries({ appId, platform })).some((binary) => binary.signedAnswers)) has = true
    }
    ;(has ? signed : skipped).push(appId)
  }

  const accountId = await accountIdFor(ctx, parsed, previousState)
  const store = await openBucket(ctx, deps, config, accountId)

  ctx.out('The host needs:')
  ctx.out(
    '  - disk for the database and the objects twice over (a copy beside the live file), and room to run the image;',
  )
  ctx.out('  - ports 80 and 443 open, and Docker with the compose plugin;')
  ctx.out('  - no DNS change yet: `cutover` makes the A and AAAA records for both names.')

  // K2: a second run keeps the one in `.torq/move/docker/.env`.
  const envFileText = (await exists(paths.dockerEnv)) ? await Bun.file(paths.dockerEnv).text() : ''
  const previous = parseEnvFile(envFileText)
  // `TORQ_CHECKS` is this command's own line, set below; a copy from an earlier run would come back as a hand-added line.
  previous.delete('TORQ_CHECKS')
  const heldSecret = previous.get('TORQ_SERVER_KEY_A') ?? ''
  const held = heldSecret === '' ? null : await serverKeyPubOfSecret(heldSecret)
  const k2 = held ? { ...held, secret: heldSecret } : await makeServerKey()
  const authSecret = previous.get('TORQ_AUTH_SECRET') || randomBytes(32).toString('base64url')
  const adminToken = await readAdminTokenOnly(root, ctx)

  await mkdir(paths.docker, { recursive: true, mode: 0o700 })
  await writeMoveFile(join(paths.docker, 'compose.yaml'), composeYaml(consoleSite.domain))
  await writeMoveFile(join(paths.docker, 'Caddyfile'), caddyfile(consoleSite.domain))
  const text = envFile({
    version,
    domain: host,
    publicUrl: origin,
    consoleDomain: consoleSite.domain,
    consoleUrl: consoleSite.origin,
    adminToken,
    authSecret,
    serverKeyA: k2.secret,
    serverKeyCurrent: 'A',
    previous,
  })
  // Checks stay off on the host until cut-over, so a started container runs no check on stale data (MD13).
  await writeMoveFile(paths.dockerEnv, setEnvValues(text, { TORQ_CHECKS: '0' }))
  await writeMoveFile(paths.k2Pub, `${k2.line}\n`)
  ctx.out(
    `${held ? 'Kept' : 'Made'} the new server key K2 (${k2.keyId}) in slot A of .torq/move/docker/.env. K1 is ${k1.keyId}.`,
  )

  // The statements (section 2).
  const signInput: SignInput = {
    version: 1,
    server: origin,
    k1: keyRef(k1),
    k2: keyRef(k2),
    apps: rows
      .filter((row) => signed.includes(row.appId))
      .map((row) => ({ appId: row.appId, seq: row.seq, keyId: row.keyId, signerKeyId: row.signerKeyId ?? null })),
  }
  await writeMoveFile(paths.signInput, `${JSON.stringify(signInput, null, 2)}\n`)
  if (signed.includes(config.appId)) {
    const stored = rows.find((row) => row.appId === config.appId)
    const seq = Math.max((stored?.seq ?? 0) + 1, nextStatementSeq(config.minStatementSeq, deps.now()))
    const file = await signAppStatements(
      ctx,
      root,
      { appId: config.appId, server: origin, k1, k2, seq, storedSignerKeyId: stored?.signerKeyId },
      newStatementKey,
    )
    await writeMoveFile(paths.statements(config.appId), `${JSON.stringify(file, null, 2)}\n`)
    ctx.out(`Signed the statements of ${config.appId} (seq ${seq}) in .torq/move/statements/${config.appId}.json`)
  } else {
    ctx.out(`${config.appId} has no signed-answer build, so it needs no statement.`)
  }
  const others = signed.filter((appId) => appId !== config.appId)
  if (others.length > 0) {
    ctx.out("\nThese apps have signed-answer builds. In each one's checkout, run:")
    ctx.out('  torq move sign <path to .torq/move/sign-input.json>')
    ctx.out('then copy the file it writes into this checkout, as <appId>.json:')
    for (const appId of others) ctx.out(`  ${appId}  ->  .torq/move/statements/${appId}.json`)
  }
  if (skipped.length > 0) ctx.out(`No statement for ${skipped.join(', ')}: no signed-answer build.`)

  const now = deps.now().toISOString()
  await saveState(root, {
    version: 1,
    server: origin,
    console: consoleSite.origin,
    accountId,
    zoneId: previousState?.zoneId ?? null,
    preparedAt: previousState?.preparedAt ?? now,
    movingSince: null,
    exportedAt: null,
    detachedAt: null,
    cutoverAt: null,
    dns: previousState?.dns ?? { server: { a: null, aaaa: null }, console: { a: null, aaaa: null } },
    skippedApps: skipped,
  })

  // The objects (section 3).
  await stage(ctx, store, root)
  // What the host holds after the staging commands below: `export` copies only what is new after this.
  await writeMoveFile(paths.stagedAtPrepare, `${(await listStaged(paths.objects)).join('\n')}\n`)
  ctx.out('\nStage the folder on the host. `create` never starts the container, so it never serves partial data:')
  for (const line of stagingCommands()) ctx.out(`  ${line}`)
  ctx.out(
    '\nRESEND_API_KEY is empty: Worker secrets cannot be read back, so set it in .env on the host to turn email alerts back on.',
  )
  ctx.out('Next: sign in the other apps, then run `torq move export`.')
}

/** The commands that stage the Docker folder and the objects on the host (section 3). */
function stagingCommands(): string[] {
  const [copy] = dockerCopyCommands(`${MOVE_DIR}/docker`)
  return [
    copy as string,
    "rsync -a .torq/move/data/objects/ user@host:torq/data/objects/ # make the folder first: ssh user@host 'mkdir -p torq/data'",
    // `docker compose cp` into a created, never started container writes into its volume: the Engine mounts a stopped
    // container's volumes for the copy (Open Question 3; from reading Docker's source, not yet run on a Docker host).
    "ssh user@host 'cd torq && docker compose create torq && docker compose cp data/. torq:/data/'",
  ]
}

// ---- sign --------------------------------------------------------------------------------------------------------

async function runSign(ctx: Context, parsed: ParsedCommand, deps: MoveDeps): Promise<void> {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  const inputPath = parsed.positionals[0] as string
  const file = Bun.file(resolvePath(ctx.cwd, inputPath))
  if (!(await file.exists())) throw new CliError(`${inputPath} not found`)
  const input: SignInput = parseSignInput(await file.text(), inputPath)
  if (!config.server || parseServerUrl(config.server).origin !== input.server) {
    throw new CliError(
      `the input file is for ${input.server}, and this checkout's torq.json says ${config.server ?? 'no server'}`,
    )
  }
  const app = input.apps.find((entry) => entry.appId === config.appId)
  if (!app) {
    throw new CliError(
      `${config.appId} is not in the input file: it has no signed-answer build, so it needs no statement`,
    )
  }
  const k1 = keyOfRef(input.k1)
  const k2 = keyOfRef(input.k2)
  const seq = Math.max(app.seq + 1, nextStatementSeq(config.minStatementSeq, deps.now()))
  const signed = await signAppStatements(
    ctx,
    root,
    { appId: config.appId, server: input.server, k1, k2, seq, storedSignerKeyId: app.signerKeyId },
    parsed.values['new-statement-key'] === true,
  )
  const out = stringOption(parsed.values.out) ?? `${config.appId}.statements.json`
  await writeMoveFile(resolvePath(ctx.cwd, out), `${JSON.stringify(signed, null, 2)}\n`)
  ctx.out(
    `Signed the statements of ${config.appId} for the new server key ${k2.keyId} (seq ${seq}). Compare that key id with the one \`torq move prepare\` printed.`,
  )
  ctx.out(`Wrote ${out}. Copy it to .torq/move/statements/${config.appId}.json in the checkout that ran \`prepare\`.`)
  ctx.out(
    `After cut-over, set "minStatementSeq": ${seq} in this checkout's torq.json (\`sign\` does not change it) and "target": "docker".`,
  )
}

// ---- export ------------------------------------------------------------------------------------------------------

async function runExport(ctx: Context, parsed: ParsedCommand, deps: MoveDeps): Promise<void> {
  const { root, config, paths, serverDir } = await openCheckout(ctx)
  let state = await requireState(root)
  if (state.cutoverAt) throw new CliError('this server was already cut over to Docker; there is nothing to export')
  if (state.detachedAt) {
    throw new CliError(
      'the Custom Domains were detached by `torq move cutover`, so the Workers no longer serve and nothing can be exported. Run `torq move cutover` again to finish, or `torq move abort`',
    )
  }
  const newStatementKey = parsed.values['new-statement-key'] === true
  warnIfLong(ctx, state, deps.now())
  const input = parseSignInput(await Bun.file(paths.signInput).text(), 'sign-input.json')

  // Every app that needs a statement has its file, before anything changes.
  const files = new Map<string, StatementsFile>()
  const missing: string[] = []
  for (const app of input.apps) {
    const file = await readStatements(root, app.appId)
    if (file) files.set(app.appId, file)
    else missing.push(app.appId)
  }
  if (missing.length > 0) {
    throw new CliError(
      `no statements file for ${missing.join(', ')}. In each app's checkout run \`torq move sign\` with .torq/move/sign-input.json, ` +
        'and copy the file it writes to .torq/move/statements/<appId>.json here',
    )
  }
  const accountId = await accountIdFor(ctx, parsed, state)
  const store = await openBucket(ctx, deps, config, accountId)
  const ramps = await activeRamps(deps.run, serverDir)
  if (ramps.length > 0) {
    throw new CliError(
      `a ramp is running: ${ramps.join('; ')}. Pause the release first (\`torq rollout <release> --pause\`)`,
    )
  }

  // An export that stops leaves no sign that its torq.db passed: `cutover` takes only one from a run that finished.
  state = await saveState(root, state, { exportedAt: null })

  // 1. Moving mode.
  ctx.out(
    'Starting moving mode: the Workers serve only health and bundles until cut-over. Launches fail, and devices keep their events.',
  )
  state = await saveState(root, state, { movingSince: state.movingSince ?? deps.now().toISOString() })
  await deployWorkers(ctx, deps, { moving: true })
  // 3. Both Workers report it, then a settle time, then no unfinished check pass.
  await waitForWorkers(ctx, deps, state, (health) => health.moving === true, 'moving mode')
  ctx.out(`Waiting ${SETTLE_MS / 1000} seconds for requests begun on the old version to end`)
  await deps.sleep(SETTLE_MS)
  let waiting = true
  for (let attempt = 0; attempt < 24 && waiting; attempt += 1) {
    waiting = (await d1Query(deps.run, serverDir, unfinishedChecksSql(deps.now()))).length > 0
    if (waiting) await deps.sleep(5000)
  }
  if (waiting)
    throw new CliError(
      'a check pass that began before moving mode has not finished after 2 minutes. Run `torq move export` again',
    )

  // 4 and 5. The dump, torq.db, the checks of its contents.
  const bytes = await d1Size(deps.run, serverDir)
  ctx.out(
    `Exporting D1 (this blocks the database; launches already fail). ${
      bytes === null
        ? 'It takes about 8 seconds plus 1 second per MB of database.'
        : `The database is ${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB, so it takes ${exportEstimate(bytes)}.`
    } Wrangler's output is not shown: it holds a private link to the dump`,
  )
  await buildDatabase(deps.run, root, serverDir)
  // From here a failure removes torq.db: one that did not pass every check must never reach the host.
  let fresh: string[]
  try {
    await compareRowCounts(deps.run, root, serverDir)
    for (const appId of signedBinaryApps(paths.db)) {
      if (files.has(appId)) continue
      const file = await readStatements(root, appId)
      if (!file) {
        throw new CliError(
          `${appId} has a signed-answer build that gained after \`prepare\` and no statements file. ` +
            'Run `torq move abort`, then `torq move prepare` (it refuses while moving mode is on) so the input file lists it, ' +
            'run `torq move sign` in its checkout, copy the file here, and run `export` again',
        )
      }
      files.set(appId, file)
    }
    await stage(ctx, store, root)
    ctx.out('Importing the statements')
    const frozen = await importStatements(deps, root, state, [...files.values()], { newStatementKey })
    ctx.out('Verifying torq.db')
    ctx.out(await verifyDatabase(deps, root, state, { files: [...files.values()], frozen, newStatementKey }))
    await cleanDataFolder(root)
    // Only torq.db and the objects that arrived since `prepare` go to the host (MD6).
    const atPrepare = new Set(
      ((await exists(paths.stagedAtPrepare)) ? await Bun.file(paths.stagedAtPrepare).text() : '').split('\n'),
    )
    fresh = (await listStaged(paths.objects)).filter((name) => !atPrepare.has(name))
    await writeMoveFile(paths.newObjects, fresh.map((name) => `${name}\n`).join(''))
  } catch (error) {
    await removeDatabase(root)
    throw error
  }
  await saveState(root, state, { exportedAt: deps.now().toISOString() })
  ctx.out(`${fresh.length} stored files are new since \`prepare\` (listed in .torq/move/new-objects.txt)`)

  ctx.out(
    '\nCopy torq.db and the new objects to the host. Stop the container and remove the old WAL files first (it may have started on an earlier run):',
  )
  for (const line of exportCommands()) ctx.out(`  ${line}`)
  ctx.out(
    '\nThen run `torq move cutover --ip <v4> [--ipv6 <v6>] --host-checked`. Moving mode lasts until cut-over; `torq move abort` ends it, and to start again after it, `torq move abort` first, then `torq move prepare` (it refuses while moving mode is on).',
  )
}

function exportCommands(): string[] {
  return [
    "ssh user@host 'cd torq && docker compose stop torq'",
    `ssh user@host 'cd torq && docker compose run --rm --no-deps --entrypoint sh torq -c "rm -f /data/torq.db-wal /data/torq.db-shm"'`,
    'rsync -a --files-from=.torq/move/new-objects.txt .torq/move/data/objects/ user@host:torq/data/objects/ && scp .torq/move/data/torq.db .torq/move/new-objects.txt user@host:torq/data/',
    // `docker compose cp -` reads a tar stream from stdin and writes into the stopped container's volume (Open Question 3;
    // from reading Docker's source, not yet run on a Docker host). Only torq.db and the new objects are copied, not the
    // whole folder again.
    `ssh user@host 'cd torq && { echo torq.db; sed "s|^|objects/|" data/new-objects.txt; } | tar -C data -cf - -T - | docker compose cp - torq:/data/ && docker compose start torq'`,
    "ssh user@host 'cd torq && docker compose ps torq'   # must show healthy",
  ]
}

// ---- cutover -----------------------------------------------------------------------------------------------------

/** IPv6 text in one form, so a resolver's answer and `--ipv6` compare. */
function normalizeIp(ip: string): string {
  if (!ip.includes(':')) return ip
  const [head = '', tail] = ip.toLowerCase().split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const fill = tail === undefined ? [] : Array(Math.max(0, 8 - left.length - right.length)).fill('0')
  return [...left, ...fill, ...right].map((group) => group.replace(/^0+(?=.)/, '')).join(':')
}

async function runCutover(ctx: Context, parsed: ParsedCommand, deps: MoveDeps): Promise<void> {
  const { root, config, paths } = await openCheckout(ctx)
  let state = await requireState(root)
  const ip = stringOption(parsed.values.ip)
  const ipv6 = stringOption(parsed.values.ipv6)
  if (ip === undefined && ipv6 === undefined)
    throw new CliError("give the host's address: --ip <v4>, --ipv6 <v6>, or both")
  if (ip !== undefined && isIP(ip) !== 4) throw new CliError('--ip must be an IPv4 address')
  if (ipv6 !== undefined && isIP(ipv6) !== 6) throw new CliError('--ipv6 must be an IPv6 address')
  const resuming = state.cutoverAt !== null

  if (!resuming) {
    if (state.exportedAt === null) throw new CliError('run `torq move export` first: nothing was exported')
    if (!(await exists(paths.db)))
      throw new CliError('.torq/move/data/torq.db is missing. Run `torq move export` again')
    if (parsed.values['host-checked'] !== true) {
      throw new CliError(
        "check the host first: `ssh user@host 'cd torq && docker compose ps torq'` must show healthy. Then run this command with --host-checked",
      )
    }
    if (state.detachedAt === null) {
      await waitForWorkers(ctx, deps, state, (health) => health.moving === true, 'moving mode')
    }
  }
  warnIfLong(ctx, state, deps.now())

  if (!resuming) {
    const accountId = await accountIdFor(ctx, parsed, state)
    const token = await ask(
      ctx,
      'Cloudflare API token (Account Workers Scripts Edit, Zone Workers Routes Edit, Zone Read, DNS Edit): ',
    )
    const cloudflare = new CloudflareApi(ctx, token, accountId)
    const hosts = [
      { name: 'server', host: hostOf(state.server) },
      { name: 'console', host: hostOf(state.console) },
    ] as const
    const zone = state.zoneId === null ? await cloudflare.findZone(hosts[0].host) : { id: state.zoneId, name: '' }
    if (zone.name !== '' && !hosts.every(({ host }) => host === zone.name || host.endsWith(`.${zone.name}`))) {
      throw new CliError(`the zone ${zone.name} does not hold both ${hosts[0].host} and ${hosts[1].host}`)
    }
    state = await saveState(root, state, { accountId, zoneId: zone.id })

    // The point of no return. The detach is `DELETE /accounts/<id>/workers/domains/<domain id>`; the hostname stops serving
    // within seconds, and the Custom Domain's read-only record goes with it (spike, 2026-12-19, Open Question 1). Until
    // it is gone Cloudflare refuses our records (code 81062). The token must also hold Zone DNS Edit: the OAuth token of
    // `wrangler login` cannot touch DNS.
    ctx.out('Point of no return: detaching the Custom Domains and creating the DNS records')
    if (state.detachedAt === null) state = await saveState(root, state, { detachedAt: deps.now().toISOString() })
    for (const { host } of hosts) {
      const domain = await cloudflare.findCustomDomain(host)
      if (domain) await cloudflare.detachCustomDomain(domain.id, host)
    }
    for (const { name, host } of hosts) {
      const held = state.dns[name]
      if (held.a === null && held.aaaa === null) {
        // The spike saw the record gone 4 s after the detach. A record still there is Cloudflare's and cannot be
        // replaced by ours, so wait for it a while before stopping.
        let old = await cloudflare.listDnsRecords(zone.id, host)
        for (let tries = 0; old.length > 0 && tries < DETACH_RECORD_TRIES; tries += 1) {
          await deps.sleep(5000)
          old = await cloudflare.listDnsRecords(zone.id, host)
        }
        if (old.length > 0) {
          throw new CliError(
            `Cloudflare still holds a DNS record for ${host} after the detach (${old.map((r) => r.type).join(', ')}). ` +
              'Remove it in the dashboard, then run `torq move cutover` again, or `torq move abort`',
          )
        }
      }
      for (const [type, address, key] of [
        ['A', ip, 'a'],
        ['AAAA', ipv6, 'aaaa'],
      ] as const) {
        if (address === undefined || state.dns[name][key] !== null) continue
        const id = await cloudflare.createDnsRecord(zone.id, { type, name: host, content: address })
        state = await saveState(root, state, { dns: { ...state.dns, [name]: { ...state.dns[name], [key]: id } } })
      }
    }

    ctx.out('Waiting for both names to resolve to the host')
    const wanted = [ip, ipv6].filter((address): address is string => address !== undefined).map(normalizeIp)
    for (const { host } of hosts) {
      let resolved = false
      for (let attempt = 0; attempt < 180 && !resolved; attempt += 1) {
        const answers = (await deps.resolve(host)).map(normalizeIp)
        resolved = wanted.every((address) => answers.includes(address))
        if (!resolved) await deps.sleep(10_000)
      }
      if (!resolved)
        throw new CliError(`${host} does not resolve to the host yet. Run \`torq move cutover\` again in a while`)
    }
    ctx.out('Both names resolve. On the host, start Caddy, which asks for its certificates only now:')
    ctx.out("  ssh user@host 'cd torq && docker compose up -d caddy'")
    let docker = false
    for (let attempt = 0; attempt < 180 && !docker; attempt += 1) {
      try {
        docker = (await readHealth(ctx, state.server)).target === 'docker'
      } catch {
        docker = false
      }
      if (!docker) await deps.sleep(10_000)
    }
    if (!docker) {
      throw new CliError(
        `${state.server}/v1/health does not answer with target: docker yet. Start Caddy on the host, then run \`torq move cutover\` again`,
      )
    }
    await checkDockerServer(ctx, state, root)
    state = await saveState(root, state, { cutoverAt: deps.now().toISOString() })
  }

  // The Workers go, the console Worker first: it holds a service binding to the device Worker. `wrangler delete --force`
  // exits 0 with no TTY, and it removes the Worker's Custom Domain too (spike, 2026-12-19).
  for (const dir of ['console', 'server']) {
    const result = await deps.run(['delete', '--force'], { cwd: join(root, '.torq', dir) })
    if (result.code !== 0 && !/not found|does not exist|\b10007\b/i.test(result.stderr + result.stdout)) {
      throw new CliError(`delete (${dir} Worker) failed:\n${(result.stderr || result.stdout).trim()}`)
    }
  }

  // The writes, in this order: `serverKeysFor` refuses a `.torq/server-key.pub` that has no key in `.torq/docker/.env`.
  const dockerDir = join(root, DOCKER_DIR)
  await mkdir(dockerDir, { recursive: true })
  for (const name of ['compose.yaml', 'Caddyfile']) await cp(join(paths.docker, name), join(dockerDir, name))
  const moveEnv = await Bun.file(paths.dockerEnv).text()
  const envText = `${moveEnv
    .split('\n')
    .filter((line) => !/^\s*TORQ_CHECKS=/.test(line))
    .join('\n')
    .replace(/\n+$/, '')}\n`
  await writeMoveFile(join(dockerDir, '.env'), envText)
  await chmod(join(dockerDir, '.env'), 0o600)
  const k2Key = parseServerKeyLine(await Bun.file(paths.k2Pub).text())
  if (!k2Key) throw new CliError('.torq/move/server-key.pub is not a key line')
  // K1 is saved first, so `abort` and a rollback can still name it; a second run finds K2 already there and keeps it.
  const current = await readServerKeyPub(root)
  if (current && current.line !== k2Key.line) await Bun.write(paths.k1Pub, `${current.line}\n`)
  await writeServerKeyPub(root, k2Key)
  const own = await readStatements(root, config.appId)
  await writeTorqConfig(root, { ...config, target: 'docker', ...(own ? { minStatementSeq: own.k2.seq } : {}) })

  ctx.out('\nThe Workers are deleted (D1 and R2 stay for 7 days), and this checkout is on Docker.')
  // Not `dockerCopyCommands()`: copying `.env` would overwrite what the operator set on the host (RESEND_API_KEY).
  ctx.out('Remove TORQ_CHECKS=0 from .env on the host and restart, so checks run again. This changes only that line:')
  ctx.out(`  ${hostChecksCommand()}`)
  ctx.out(
    '\nIn each other checkout of this server, set "target": "docker" in torq.json, and "minStatementSeq" to the value `torq move sign` printed.',
  )
  ctx.out('Resume any release whose ramp you paused (`torq rollout <release> --unpause`).')
}

/** The one edit `cutover` asks for on the host: the line `prepare` added goes, and the container restarts. */
function hostChecksCommand(): string {
  return `ssh user@host "cd torq && sed -i '/^TORQ_CHECKS=/d' .env && docker compose up -d"`
}

/**
 * The server that answers at the address is the one built here: it reports K2 as its key, and holds each app's K2
 * statement at the number `export` imported. A host that got an older `torq.db` or another `.env` stops the cut-over now,
 * before the Workers (and K1) are deleted.
 */
async function checkDockerServer(ctx: Context, state: MoveState, root: string): Promise<void> {
  const paths = movePaths(root)
  const k2 = parseServerKeyLine(await Bun.file(paths.k2Pub).text())
  if (!k2) throw new CliError('.torq/move/server-key.pub is not a key line')
  const health = await readHealth(ctx, state.server)
  const again =
    'Copy torq.db and .env to the host again, restart it, then run `torq move cutover` again (`torq move abort` still works)'
  if (health.serverKey !== k2.line) {
    throw new CliError(
      `the Docker server answers, but reports ${health.serverKey ? `server key ${health.serverKey.split(':')[0]}` : 'no server key'} ` +
        `instead of K2 (${k2.keyId}), so the Workers were kept. ${again}`,
    )
  }
  const api = new AdminApi(state.server, await readAdminTokenOnly(root, ctx), ctx.fetch)
  const rows = await api.serverStatements()
  const names = ((await exists(paths.statementsDir)) ? await readdir(paths.statementsDir) : []).filter((name) =>
    name.endsWith('.json'),
  )
  for (const name of names.sort()) {
    const file = await readStatements(root, name.replace(/\.json$/, ''))
    if (!file) continue
    const row = rows.find((entry) => entry.appId === file.appId)
    if (row?.seq !== file.k2.seq || row.keyId !== k2.keyId) {
      throw new CliError(
        `the Docker server holds ${row ? `a statement for ${file.appId} at seq ${row.seq} for key ${row.keyId}` : `no statement for ${file.appId}`}, ` +
          `not the one \`export\` imported (seq ${file.k2.seq}, key ${k2.keyId}), so the Workers were kept. ${again}`,
      )
    }
  }
}

// ---- abort -------------------------------------------------------------------------------------------------------

async function runAbort(ctx: Context, parsed: ParsedCommand, deps: MoveDeps): Promise<void> {
  const { root, config, paths } = await openCheckout(ctx)
  let state = await requireState(root)
  if (state.cutoverAt) {
    throw new CliError(
      'the Workers were deleted at cut-over, so there is nothing to abort. Rollback after cut-over is manual: see the "Move a server to Docker" page of the docs',
    )
  }
  warnIfLong(ctx, state, deps.now())
  const afterDetach = state.detachedAt !== null
  if (!afterDetach && state.movingSince === null) {
    ctx.out('The Workers are not in moving mode and nothing was detached: there is nothing to undo.')
    return
  }
  if (afterDetach) {
    const accountId = await accountIdFor(ctx, parsed, state)
    const token = await ask(
      ctx,
      'Cloudflare API token (Account Workers Scripts Edit, Zone Workers Routes Edit, Zone Read, DNS Edit): ',
    )
    const cloudflare = new CloudflareApi(ctx, token, accountId)
    const zoneId = state.zoneId ?? (await cloudflare.findZone(hostOf(state.server))).id
    // (1) The DNS records cutover made, by their ids.
    for (const name of ['server', 'console'] as const) {
      for (const key of ['a', 'aaaa'] as const) {
        const id = state.dns[name][key]
        if (id === null) continue
        await cloudflare.deleteDnsRecord(zoneId, id, hostOf(state[name]))
        state = await saveState(root, state, { dns: { ...state.dns, [name]: { ...state.dns[name], [key]: null } } })
      }
    }
  }
  // (2) Both Workers again, without moving mode and with their routes, which recreates the Custom Domains.
  ctx.out('Redeploying the Workers without moving mode')
  // After the detach the name has no Custom Domain, or still answers as Docker from a resolver's cache: reading its health
  // would fail or refuse. The state in `.torq/move` is what this command acts on, so the health checks are skipped.
  await deployWorkers(ctx, deps, { moving: false, skipHealthChecks: afterDetach })
  if (afterDetach) {
    // (3) The address answers from Cloudflare again.
    await waitForWorkers(
      ctx,
      deps,
      state,
      (health) => health.moving !== true && (health.target ?? 'cloudflare') === 'cloudflare',
      'the Workers',
    )
    // (4) K1 again, with a seq above K2's: a device may hold K2's statement.
    const api = new AdminApi(state.server, await readAdminTokenOnly(root, ctx), ctx.fetch)
    const names = ((await exists(paths.statementsDir)) ? await readdir(paths.statementsDir) : [])
      .filter((name) => name.endsWith('.json'))
      .sort()
    for (const name of names) {
      const file = await readStatements(root, name.replace(/\.json$/, ''))
      if (file) {
        await api.putServerStatement(file.appId, file.abort.statement)
        ctx.out(`Certified ${file.appId} for K1 again (seq ${file.abort.seq}).`)
      }
    }
    if (!names.includes(`${config.appId}.json`) && !state.skippedApps.includes(config.appId)) {
      ctx.out(`No statements file for ${config.appId}: run \`torq keys certify\` here against Cloudflare.`)
    }
  }
  // (5)
  await saveState(root, state, { movingSince: null, detachedAt: null, exportedAt: null })
  ctx.out('\nThe move is aborted. `.torq/move/` is kept; run `torq move prepare` to start again.')
}

// ---- finish ------------------------------------------------------------------------------------------------------

async function runFinish(ctx: Context, parsed: ParsedCommand, deps: MoveDeps): Promise<void> {
  const { root, serverDir } = await openCheckout(ctx)
  const state = await requireState(root)
  if (!state.cutoverAt)
    throw new CliError(
      'the server was not cut over, so there is nothing to finish. Run `torq move cutover`, or `torq move abort`',
    )
  const due = new Date(new Date(state.cutoverAt).getTime() + ROLLBACK_WINDOW_MS)
  if (deps.now() < due && parsed.values.now !== true) {
    throw new CliError(`the rollback window runs until ${due.toISOString()}. Wait, or pass --now to give it up`)
  }
  let database = 'the D1 database'
  let bucket = 'the R2 bucket'
  try {
    const wrangler = JSON.parse(await readFile(join(serverDir, 'wrangler.jsonc'), 'utf8')) as {
      d1_databases?: { database_name?: string }[]
      r2_buckets?: { bucket_name?: string }[]
    }
    database = wrangler.d1_databases?.[0]?.database_name ?? database
    bucket = wrangler.r2_buckets?.[0]?.bucket_name ?? bucket
  } catch {
    ctx.out('.torq/server/wrangler.jsonc is gone: use the names shown in the Cloudflare dashboard.')
  }
  ctx.out(
    'After a last backup of the Docker volume (see the Docker page of the docs), delete what is left on Cloudflare:',
  )
  ctx.out(`  cd .torq/server && bunx wrangler d1 delete ${database}`)
  ctx.out(`  cd .torq/server && bunx wrangler r2 bucket delete ${bucket}   # empty the bucket first`)
  ctx.out(
    `Also remove the certificate Cloudflare issued for ${hostOf(state.server)} and ${hostOf(state.console)} (SSL/TLS, Edge Certificates in the dashboard).`,
  )
  if (ctx.confirm && (await ctx.confirm('Delete .torq/move/ (the database, K2 and the statements) now?'))) {
    await rm(movePaths(root).dir, { recursive: true, force: true })
    ctx.out('Deleted .torq/move/.')
  } else {
    ctx.out('.torq/move/ stays. It holds the database and K2: delete it when you are done.')
  }
}
