// The in-process server `export` starts on the outgoing `torq.db` (move-to-docker.md, sections 2 and 5): it imports the
// statements through the server's own PUT route, and it answers the verification launches. `AdminApi`'s fetch calls
// `running.handle(new Request(...))`, so no request leaves the process.
import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { cp, mkdir, readdir, rm, stat, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  base64UrlDecode,
  base64UrlEncode,
  parseAssetList,
  validateServerStatement,
  verifyLaunchEnvelope,
  type LaunchEnvelopeConfig,
} from 'torq-protocol'
import { AdminApi, type ServerStatementRow } from '../api'
import { CliError, HttpError } from '../errors'
import { parseEnvFile } from '../docker'
import { parseServerKeyLine } from '../keys'
import type { DeployDeps } from './deploy'
import { movePaths, type MoveState, type StatementsFile } from './move-files'

/** The `ServerConfig` fields the CLI sets, typed locally: `bun.js` is a built file the CLI imports at run time. */
export interface MoveServerConfig {
  publicUrl: string
  adminToken: string
  authSecret: string
  dataDir: string
  port: number
  hostname: string
  trustProxy: boolean
  dev: boolean
  serverKeyA: string
  serverKeyCurrent: 'A'
  migrationsDir: string
  consoleDir: string
  timer: boolean
  log: (line: string) => void
}

export interface RunningMoveServer {
  /** The port it listens on, on 127.0.0.1. */
  port: number
  handle(request: Request, socketAddress?: string | null): Promise<Response>
  stop(): Promise<void>
}

/** Starts the Docker entry from its built file. A seam: tests pass a function that starts the server from source. */
export type StartServer = (bunFile: string, config: MoveServerConfig) => Promise<RunningMoveServer>

export const realStartServer: StartServer = async (bunFile, config) => {
  const entry = (await import(bunFile)) as { start?: (config: MoveServerConfig) => Promise<RunningMoveServer> }
  if (typeof entry.start !== 'function') throw new CliError(`${bunFile} does not export start(); build torq-cli again`)
  return entry.start(config)
}

interface MoveEnv {
  adminToken: string
  authSecret: string
  k2Secret: string
}

/** The admin token, auth secret and K2 that `prepare` wrote to `.torq/move/docker/.env`. */
export async function readMoveEnv(root: string): Promise<MoveEnv> {
  const file = Bun.file(movePaths(root).dockerEnv)
  if (!(await file.exists())) throw new CliError('.torq/move/docker/.env not found. Run `torq move prepare`')
  const values = parseEnvFile(await file.text())
  const get = (name: string) => {
    const value = values.get(name)
    if (!value) throw new CliError(`.torq/move/docker/.env has no ${name}. Run \`torq move prepare\` again`)
    return value
  }
  if (get('TORQ_SERVER_KEY_CURRENT') !== 'A') throw new CliError('.torq/move/docker/.env must hold K2 in slot A')
  return {
    adminToken: get('TORQ_ADMIN_TOKEN'),
    authSecret: get('TORQ_AUTH_SECRET'),
    k2Secret: get('TORQ_SERVER_KEY_A'),
  }
}

async function startOn(
  deps: { server: DeployDeps['server']; startServer: StartServer },
  env: MoveEnv,
  state: MoveState,
  dataDir: string,
): Promise<RunningMoveServer> {
  return deps.startServer(deps.server.bunFile, {
    publicUrl: state.server,
    adminToken: env.adminToken,
    authSecret: env.authSecret,
    dataDir,
    port: 0,
    // The requests go to `handle()`, not through the socket, so nothing outside this machine needs to reach it.
    hostname: '127.0.0.1',
    trustProxy: false,
    dev: false,
    serverKeyA: env.k2Secret,
    serverKeyCurrent: 'A',
    migrationsDir: deps.server.migrationsDir,
    consoleDir: deps.server.assetsDir,
    // No timer: nothing here may run a check.
    timer: false,
    log: () => undefined,
  })
}

const handleFetch = (running: RunningMoveServer): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) =>
    running.handle(input instanceof Request ? input : new Request(String(input), init))) as typeof fetch

/** True when `signature` (`<keyId>.<base64url r||s>`) verifies over `statement` with one of the key lines. */
async function statementSignatureVerifies(
  statement: string,
  signature: string,
  releasePublicKeys: string[],
): Promise<boolean> {
  const dot = signature.indexOf('.')
  if (dot < 0) return false
  const line = releasePublicKeys.find((entry) => entry.slice(0, entry.indexOf(':')) === signature.slice(0, dot))
  const raw = base64UrlDecode(signature.slice(dot + 1))
  if (!line || !raw || raw.length !== 64) return false
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      Buffer.from(line.slice(line.indexOf(':') + 1), 'base64'),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      raw,
      new TextEncoder().encode(`torq-server-key-v1\n${statement}`),
    )
  } catch {
    return false
  }
}

/** The rows of `GET /v1/admin/server-statements` of the database as it came from D1, before any statement is put. */
export type FrozenStatements = ServerStatementRow[]

/**
 * Imports the statements into the outgoing `torq.db` (section 2): the server runs in this process on `.torq/move/data`
 * with K2 current and the timer off, and each statement is PUT through the route the CLI uses everywhere. The server
 * checks the shape, K2 as the key, and a `seq` above the frozen row's and at most a day ahead. The CLI adds what the
 * server cannot: the release signature, and the signer key matching the frozen row's unless `--new-statement-key`.
 * Returns the frozen rows. The server is stopped before it returns.
 */
export async function importStatements(
  deps: { server: DeployDeps['server']; startServer: StartServer },
  root: string,
  state: MoveState,
  files: StatementsFile[],
  options: { newStatementKey: boolean },
): Promise<FrozenStatements> {
  const paths = movePaths(root)
  const env = await readMoveEnv(root)
  const k2 = parseServerKeyLine((await Bun.file(paths.k2Pub).text()).trim())
  if (!k2) throw new CliError('.torq/move/server-key.pub is not a key line. Run `torq move prepare` again')
  const running = await startOn(deps, env, state, paths.data)
  try {
    const health = (await (await running.handle(new Request(`${state.server}/v1/health`))).json()) as {
      serverKey?: string | null
    }
    if (health.serverKey !== k2.line) {
      throw new CliError('the server on the outgoing database does not report K2 (.torq/move/server-key.pub)')
    }
    const api = new AdminApi(state.server, env.adminToken, handleFetch(running))
    const frozen = await api.serverStatements()
    for (const file of files) {
      const { statement, signature } = file.k2.statement
      let parsed
      try {
        parsed = validateServerStatement(statement)
      } catch (error) {
        throw new CliError(
          `the statement of ${file.appId} is not valid: ${error instanceof Error ? error.message : error}`,
        )
      }
      if (parsed.appId !== file.appId || parsed.server !== state.server || parsed.seq !== file.k2.seq) {
        throw new CliError(
          `the statement of ${file.appId} names another app, server or seq than its file. Sign it again`,
        )
      }
      if (parsed.key !== k2.spki) {
        throw new CliError(`the statement of ${file.appId} names a key other than K2 (${k2.keyId}). Sign it again`)
      }
      if (!(await statementSignatureVerifies(statement, signature, file.releasePublicKeys))) {
        throw new CliError(
          `the release signature of the statement of ${file.appId} does not verify with the public keys in its file. Sign it again`,
        )
      }
      const row = frozen.find((entry) => entry.appId === file.appId)
      const signer = signature.slice(0, signature.indexOf('.'))
      if (row?.signerKeyId && row.signerKeyId !== signer && !options.newStatementKey) {
        throw new CliError(
          `the stored statement of ${file.appId} was signed with release key ${row.signerKeyId}, and the new one with ${signer}. ` +
            'Builds that trust only the first would reject K2. Sign again with that key, or pass `--new-statement-key` ' +
            'once every build in use trusts the new one',
        )
      }
      try {
        await api.putServerStatement(file.appId, file.k2.statement)
      } catch (error) {
        if (error instanceof HttpError && (error.status === 409 || error.status === 400)) {
          throw new CliError(
            `the server refused the statement of ${file.appId}: ${error.detail ?? error.message}. ` +
              'If a checkout certified this app after `prepare`, run `torq move sign` there again (or `prepare` here)',
          )
        }
        throw error
      }
    }
    return frozen
  } finally {
    await running.stop()
  }
}

/** The statement files a verification launch needs, keyed by app. */
export interface VerifyInput {
  files: StatementsFile[]
  frozen: FrozenStatements
  /** `--new-statement-key`: the stored statement's signer is not the one builds in use will trust, so it is not checked. */
  newStatementKey: boolean
}

async function sha256File(path: string): Promise<string | null> {
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(await file.arrayBuffer())
  return hasher.digest('hex')
}

/** Every bundle and asset a live release names is in `objects/` with a matching hash. Returns how many files it checked. */
async function checkObjects(db: Database, objects: string): Promise<number> {
  const checked = new Map<string, boolean>()
  const check = async (sha256: string, what: string, release: string): Promise<void> => {
    let ok = checked.get(sha256)
    if (ok === undefined) {
      ok = (await sha256File(join(objects, sha256))) === sha256
      checked.set(sha256, ok)
    }
    if (!ok)
      throw new CliError(`${what} ${sha256} of release ${release} is missing from the objects or its hash differs`)
  }
  const rows = db.query('SELECT id, manifest FROM releases WHERE enabled = 1').all() as {
    id: string
    manifest: string
  }[]
  for (const row of rows) {
    let manifest: { bundle?: { sha256?: string }; assets?: { sha256?: string } }
    try {
      manifest = JSON.parse(row.manifest)
    } catch {
      throw new CliError(`the manifest of release ${row.id} is not JSON`)
    }
    if (typeof manifest.bundle?.sha256 !== 'string') throw new CliError(`release ${row.id} names no bundle`)
    await check(manifest.bundle.sha256, 'the bundle', row.id)
    const listHash = manifest.assets?.sha256
    if (typeof listHash === 'string') {
      await check(listHash, 'the asset list', row.id)
      const list = parseAssetList(await Bun.file(join(objects, listHash)).text(), { strict: false })
      for (const entry of list.files) if (entry.from === 'update') await check(entry.sha256, 'the asset', row.id)
    }
  }
  return checked.size
}

/**
 * Checks the outgoing database (section 5) on a scratch copy, so the launches write there and not into the `torq.db`
 * that goes to the host. It runs the schema and integrity checks, confirms every live release's objects, and sends one
 * signed launch for each app, platform and channel with a release. Each answer must verify twice with
 * `verifyLaunchEnvelope`: with the app's release keys, and with only the key the frozen statement's signature names, as
 * an older build trusts it. The request carries the frozen row's `statementSeq`, so the answer must not be
 * `old_statement`. Returns a line that says what was checked.
 */
export async function verifyDatabase(
  deps: { server: DeployDeps['server']; startServer: StartServer },
  root: string,
  state: MoveState,
  input: VerifyInput,
): Promise<string> {
  const paths = movePaths(root)
  const env = await readMoveEnv(root)
  const k2 = parseServerKeyLine((await Bun.file(paths.k2Pub).text()).trim())
  if (!k2) throw new CliError('.torq/move/server-key.pub is not a key line. Run `torq move prepare` again')
  const scratch = join(paths.dir, 'scratch')
  await rm(scratch, { recursive: true, force: true })
  await mkdir(scratch, { recursive: true, mode: 0o700 })
  try {
    await cp(paths.db, join(scratch, 'torq.db'))
    // The objects are linked, not copied: the launches write only to the database.
    await symlink(paths.objects, join(scratch, 'objects'), 'dir')

    // Not read-only: the file is in WAL mode, and SQLite makes its shared-memory file on open. It is a scratch copy.
    const db = new Database(join(scratch, 'torq.db'))
    const releases: {
      app_id: string
      platform: string
      channel: string
      framework_id: string
      framework: string
    }[] = []
    let signedVersions: { app_id: string; platform: string; binary_version: string }[]
    let objectsChecked: number
    try {
      const integrity = db.query('PRAGMA integrity_check').all() as { integrity_check: string }[]
      if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok')
        throw new CliError('integrity_check found problems in torq.db')
      if (db.query('PRAGMA foreign_key_check').all().length > 0)
        throw new CliError('foreign_key_check found broken references in torq.db')
      const applied = new Set(
        (db.query('SELECT name FROM d1_migrations').all() as { name: string }[]).map((row) => row.name),
      )
      const wanted = (await readdir(deps.server.migrationsDir)).filter((name) => /^\d+_.+\.sql$/.test(name))
      const missing = wanted.filter((name) => !applied.has(name))
      if (missing.length > 0) {
        throw new CliError(
          `torq.db lacks migration(s) of this CLI: ${missing.join(', ')}. The CLI, the Workers and the image must be one version`,
        )
      }
      objectsChecked = await checkObjects(db, paths.objects)
      releases.push(
        ...(db
          .query(
            // The newest release of each channel gives the framework the launch asks for.
            `SELECT app_id, platform, channel, framework_id, framework FROM releases r
             WHERE seq = (SELECT MAX(seq) FROM releases WHERE app_id = r.app_id AND platform = r.platform AND channel = r.channel)
             ORDER BY app_id, platform, channel`,
          )
          .all() as typeof releases),
      )
      signedVersions = db
        .query(
          'SELECT app_id, platform, MIN(binary_version) AS binary_version FROM binaries WHERE signed_answers = 1 GROUP BY app_id, platform',
        )
        .all() as typeof signedVersions
    } finally {
      db.close()
    }

    const running = await startOn(deps, env, state, scratch)
    try {
      const health = (await (await running.handle(new Request(`${state.server}/v1/health`))).json()) as {
        serverKey?: string | null
      }
      if (health.serverKey !== k2.line) throw new CliError('the verification server does not report K2')
      let launches = 0
      for (const release of releases) {
        const file = input.files.find((entry) => entry.appId === release.app_id)
        const binary = signedVersions.find((row) => row.app_id === release.app_id && row.platform === release.platform)
        // An app with no signed-answer build on this platform has no statement to check.
        if (!file || !binary) continue
        const frozen = input.frozen.find((row) => row.appId === release.app_id)
        const statementSeq = frozen?.seq ?? 0
        launches += 1
        const body = JSON.stringify({
          appId: release.app_id,
          platform: release.platform,
          channel: release.channel,
          installId: `verify-${launches}`,
          binaryVersion: binary.binary_version,
          frameworkId: release.framework_id,
          framework: release.framework,
          currentUpdateId: null,
          failedUpdateIds: [],
          events: [],
          nonce: base64UrlEncode(randomBytes(16)),
          statementSeq,
        })
        const requestBytes = new TextEncoder().encode(body)
        const response = await running.handle(
          new Request(`${state.server}/v1/launch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          }),
        )
        const text = await response.text()
        const where = `${release.app_id} ${release.platform} ${release.channel}`
        const signerId = (input.newStatementKey ? null : frozen?.signerKeyId) ?? file.signerKeyId
        const trusted = file.releasePublicKeys.filter((line) => line.slice(0, line.indexOf(':')) === signerId)
        for (const [label, keys] of [
          ['the release keys', file.releasePublicKeys],
          [`only release key ${signerId}`, trusted],
        ] as const) {
          const config: LaunchEnvelopeConfig = {
            releasePublicKeys: keys,
            appId: release.app_id,
            server: state.server,
            statementSeq,
          }
          const verdict = await verifyLaunchEnvelope(config, response.status, requestBytes, text)
          if (!verdict.ok) {
            throw new CliError(
              `the launch for ${where} was rejected as ${verdict.reason} when checked with ${label} (status ${response.status})`,
            )
          }
        }
      }
      return `Checked the schema, integrity, ${objectsChecked} stored files and ${launches} signed launches`
    } finally {
      await running.stop()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** Removes what starting the server leaves in the data folder, so only `torq.db` and `objects/` go to the host. */
export async function cleanDataFolder(root: string): Promise<void> {
  const paths = movePaths(root)
  for (const name of ['torq.db-wal', 'torq.db-shm']) await rm(join(paths.data, name), { force: true })
  await rm(join(paths.data, 'backups'), { recursive: true, force: true })
}

/** True when a file exists. */
export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}
