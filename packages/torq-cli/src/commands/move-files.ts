// The files `torq move` keeps in `.torq/move/` (move-to-docker.md, PR M2, "Files"). Each has a `version` (now 1) and a
// reader that refuses an unknown version, a missing field or a wrong type, and names the file. They are written with
// mode 0600: the folder holds the database, the new server key and the statements.
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CliError } from '../errors'

export const MOVE_DIR = '.torq/move'

/** Where each file of the move is, under the main checkout's root. */
export function movePaths(root: string) {
  const dir = join(root, MOVE_DIR)
  return {
    dir,
    state: join(dir, 'state.json'),
    signInput: join(dir, 'sign-input.json'),
    statementsDir: join(dir, 'statements'),
    statements: (appId: string) => join(dir, 'statements', `${appId}.json`),
    docker: join(dir, 'docker'),
    dockerEnv: join(dir, 'docker', '.env'),
    k2Pub: join(dir, 'server-key.pub'),
    k1Pub: join(dir, 'k1-server-key.pub'),
    dump: join(dir, 'dump.sql'),
    data: join(dir, 'data'),
    db: join(dir, 'data', 'torq.db'),
    objects: join(dir, 'data', 'objects'),
    /** The staged files when `prepare` copied them, and the ones `export` added after: what the host still needs. */
    stagedAtPrepare: join(dir, 'staged-at-prepare.txt'),
    newObjects: join(dir, 'new-objects.txt'),
  }
}

/** Writes a file of the move owner-only, making its folder first. `Bun.write` ignores `mode`, so node:fs writes it. */
export async function writeMoveFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, text, { mode: 0o600 })
  await chmod(path, 0o600)
}

const VERSION = 1

function parseJson(name: string, text: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new CliError(`${name} is not valid JSON`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError(`${name} must be a JSON object`)
  }
  const record = value as Record<string, unknown>
  if (record.version !== VERSION) {
    throw new CliError(
      `${name} has version ${JSON.stringify(record.version)}, and this torq-cli reads version ${VERSION}. ` +
        'Use the same torq-cli version for every step of a move',
    )
  }
  return record
}

function field<T>(
  name: string,
  record: Record<string, unknown>,
  key: string,
  check: (value: unknown) => value is T,
): T {
  const value = record[key]
  if (!check(value)) throw new CliError(`${name}: "${key}" is missing or has the wrong type`)
  return value
}

const isString = (value: unknown): value is string => typeof value === 'string' && value !== ''
const isSeq = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1
const isStringOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string'
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

// ---- sign-input.json ---------------------------------------------------------------------------------------------

export interface KeyRef {
  keyId: string
  /** The public key, SPKI DER as base64. */
  publicKey: string
}

export interface SignInputApp {
  appId: string
  /** The app's stored statement: its `seq`, the server key it names and the release key that signed it. */
  seq: number
  keyId: string
  /** Null when the server did not say, which an older server does not. */
  signerKeyId: string | null
}

export interface SignInput {
  version: 1
  server: string
  k1: KeyRef
  k2: KeyRef
  apps: SignInputApp[]
}

function keyRef(name: string, record: Record<string, unknown>, key: string): KeyRef {
  const value = field(name, record, key, isRecord)
  return {
    keyId: field(`${name}: ${key}`, value, 'keyId', isString),
    publicKey: field(`${name}: ${key}`, value, 'publicKey', isString),
  }
}

export function parseSignInput(text: string, name = 'sign-input.json'): SignInput {
  const record = parseJson(name, text)
  const apps = field(name, record, 'apps', Array.isArray)
  return {
    version: VERSION,
    server: field(name, record, 'server', isString),
    k1: keyRef(name, record, 'k1'),
    k2: keyRef(name, record, 'k2'),
    apps: apps.map((entry, i): SignInputApp => {
      const where = `${name}: apps[${i}]`
      if (!isRecord(entry)) throw new CliError(`${where} must be an object`)
      return {
        appId: field(where, entry, 'appId', isString),
        seq: field(where, entry, 'seq', isSeq),
        keyId: field(where, entry, 'keyId', isString),
        signerKeyId: field(where, entry, 'signerKeyId', isStringOrNull),
      }
    }),
  }
}

// ---- statements/<appId>.json -------------------------------------------------------------------------------------

/** What `AdminApi.putServerStatement` sends. */
export interface StatementBody {
  statement: string
  signature: string
}

export interface StatementPair {
  seq: number
  statement: StatementBody
}

export interface StatementsFile {
  version: 1
  appId: string
  /** The release key that signed both statements. */
  signerKeyId: string
  /** The app's release public keys, `<keyId>:<base64 SPKI>`, which `export` verifies the signatures with. */
  releasePublicKeys: string[]
  /** The statement that names K2. */
  k2: StatementPair
  /** The statement that names K1, kept for `abort`: its `seq` is exactly `k2.seq + 1`. */
  abort: StatementPair
}

function pair(name: string, record: Record<string, unknown>, key: string): StatementPair {
  const where = `${name}: ${key}`
  const value = field(name, record, key, isRecord)
  const body = field(where, value, 'statement', isRecord)
  return {
    seq: field(where, value, 'seq', isSeq),
    statement: {
      statement: field(`${where}.statement`, body, 'statement', isString),
      signature: field(`${where}.statement`, body, 'signature', isString),
    },
  }
}

export function parseStatementsFile(text: string, name: string): StatementsFile {
  const record = parseJson(name, text)
  const keys = field(name, record, 'releasePublicKeys', Array.isArray)
  if (keys.length === 0 || keys.some((line) => !isString(line))) {
    throw new CliError(`${name}: "releasePublicKeys" must be a list of key lines`)
  }
  const file: StatementsFile = {
    version: VERSION,
    appId: field(name, record, 'appId', isString),
    signerKeyId: field(name, record, 'signerKeyId', isString),
    releasePublicKeys: keys as string[],
    k2: pair(name, record, 'k2'),
    abort: pair(name, record, 'abort'),
  }
  if (file.abort.seq !== file.k2.seq + 1) {
    throw new CliError(`${name}: the abort statement's seq must be the K2 statement's seq plus 1`)
  }
  return file
}

// ---- state.json --------------------------------------------------------------------------------------------------

export interface DnsRecordIds {
  a: string | null
  aaaa: string | null
}

export interface MoveState {
  version: 1
  server: string
  console: string
  accountId: string | null
  zoneId: string | null
  preparedAt: string
  movingSince: string | null
  exportedAt: string | null
  detachedAt: string | null
  cutoverAt: string | null
  dns: { server: DnsRecordIds; console: DnsRecordIds }
  /** Apps with no signed-answer binary: they need no statement, and their old row stays unused. */
  skippedApps: string[]
}

const isDnsIds = (value: unknown): value is DnsRecordIds =>
  isRecord(value) && isStringOrNull(value.a) && isStringOrNull(value.aaaa) && 'a' in value && 'aaaa' in value

export function parseState(text: string, name = 'state.json'): MoveState {
  const record = parseJson(name, text)
  const dns = field(name, record, 'dns', isRecord)
  const skipped = field(name, record, 'skippedApps', Array.isArray)
  if (skipped.some((app) => typeof app !== 'string'))
    throw new CliError(`${name}: "skippedApps" must be a list of text`)
  return {
    version: VERSION,
    server: field(name, record, 'server', isString),
    console: field(name, record, 'console', isString),
    accountId: field(name, record, 'accountId', isStringOrNull),
    zoneId: field(name, record, 'zoneId', isStringOrNull),
    preparedAt: field(name, record, 'preparedAt', isString),
    movingSince: field(name, record, 'movingSince', isStringOrNull),
    exportedAt: field(name, record, 'exportedAt', isStringOrNull),
    detachedAt: field(name, record, 'detachedAt', isStringOrNull),
    cutoverAt: field(name, record, 'cutoverAt', isStringOrNull),
    dns: {
      server: field(`${name}: dns`, dns, 'server', isDnsIds),
      console: field(`${name}: dns`, dns, 'console', isDnsIds),
    },
    skippedApps: skipped as string[],
  }
}

/** The state of a move, or null before `prepare`. */
export async function readState(root: string): Promise<MoveState | null> {
  const path = movePaths(root).state
  const file = Bun.file(path)
  if (!(await file.exists())) return null
  return parseState(await file.text())
}

export async function writeState(root: string, state: MoveState): Promise<void> {
  await writeMoveFile(movePaths(root).state, `${JSON.stringify(state, null, 2)}\n`)
}

/** Like `readState`, but a missing file is an error that says to run `prepare`. */
export async function requireState(root: string): Promise<MoveState> {
  const state = await readState(root)
  if (!state)
    throw new CliError('no move was prepared in this checkout (.torq/move/state.json). Run `torq move prepare`')
  return state
}
