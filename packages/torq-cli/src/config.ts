import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from './context'
import { CliError } from './errors'

export interface TorqConfig {
  appId: string
  channel: string
  server: string | null
  workerName: string
  /** The console Worker's URL. `torq deploy` writes it. */
  console?: string
  /** Where the server runs. Missing means `cloudflare`. */
  target?: DeployTarget
  /** The app's binaries accept only launch answers the server signed (protocol v2). Missing means an app from before 0.2. */
  signedAnswers?: boolean
  /** The `seq` of the last statement this app signed, or 0 before the first. It goes into the native config. */
  minStatementSeq?: number
  /** `react-native` for a React Native app; missing means NitroUI. */
  framework?: Framework
  /** Folded into a React Native app's fingerprint for native inputs no file in the checkout shows. */
  nativeSalt?: string
  /** What differs from the template defaults when the app bundles its JavaScript another way (React Native only). */
  bundle?: { ios?: BundleSettings; android?: BundleSettings }
  /** Lines of `<keyId>:<base64 SPKI DER>`, the primary key first. `torq init` writes them for Expo apps. */
  publicKeys?: string[]
  /** What `torq sim build` signs with, when not the debug keystore. The passwords come from the environment. */
  sim?: { keystore?: string; alias?: string }
}

export type Framework = 'nitro-ui' | 'react-native'

export interface BundleSettings {
  entryFile?: string
  config?: string
  extraArgs?: string[]
  hermesFlags?: string[]
}

export type DeployTarget = 'cloudflare' | 'docker'

export interface AppJson {
  name: string
  entry: string
  reactCompiler: boolean
  iosProject: string
}

const SLUG = /^[a-z0-9-]{1,64}$/

/** The largest `seq` a statement can carry: it has to fit Android's integer meta-data. */
export const MAX_STATEMENT_SEQ = 2 ** 31 - 1

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function dependsOn(pkg: Record<string, unknown> | null, name: string): boolean {
  if (pkg === null) return false
  return ['dependencies', 'devDependencies', 'peerDependencies'].some((field) => {
    const group = pkg[field]
    return group !== null && typeof group === 'object' && name in (group as Record<string, unknown>)
  })
}

/**
 * The nearest folder at or above `cwd` that holds `torq.json`, `app.json`, or a `package.json` that depends on
 * `react-native`. In each folder they are checked in that order.
 */
export function findAppRoot(cwd: string): string {
  let dir = cwd
  for (;;) {
    if (existsSync(join(dir, 'torq.json')) || existsSync(join(dir, 'app.json'))) return dir
    const pkg = join(dir, 'package.json')
    if (existsSync(pkg) && dependsOn(readJsonFile(pkg), 'react-native')) return dir
    const parent = dirname(dir)
    if (parent === dir) {
      throw new CliError(
        'no torq.json, app.json or package.json that depends on react-native found in this folder or any folder above it',
      )
    }
    dir = parent
  }
}

/**
 * The framework of the app at `root`: `torq.json`'s `framework` when it names one, else React Native when
 * `package.json` depends on `react-native`, else NitroUI. `expo` is true when `package.json` depends on `expo`.
 */
export function detectFramework(root: string): { framework: Framework; expo: boolean } {
  const pkg = readJsonFile(join(root, 'package.json'))
  const expo = dependsOn(pkg, 'expo')
  const declared = readJsonFile(torqJsonPath(root))?.framework
  if (declared === 'react-native' || declared === 'nitro-ui') return { framework: declared, expo }
  return { framework: dependsOn(pkg, 'react-native') ? 'react-native' : 'nitro-ui', expo }
}

/** Other update systems. Two of them would both choose the bundle (R16); the Expo plugin refuses the same list. */
export const OTHER_UPDATE_SYSTEMS = [
  'expo-updates',
  'react-native-code-push',
  '@revopush/react-native-code-push',
  '@code-push-next/react-native-code-push',
  '@hot-updater/react-native',
  'react-native-update',
  'react-native-ota-hot-update',
] as const

/** The first other update system `package.json` depends on, or null. */
export function otherUpdateSystem(root: string): string | null {
  const pkg = readJsonFile(join(root, 'package.json'))
  return OTHER_UPDATE_SYSTEMS.find((name) => dependsOn(pkg, name)) ?? null
}

/** `this project uses <package>. Remove it first: two update systems would both choose the bundle.` */
export const otherUpdateSystemMessage = (name: string): string =>
  `this project uses ${name}. Remove it first: two update systems would both choose the bundle.`

/**
 * An Expo app whose native folders are generated by `expo prebuild` (continuous native generation): it depends on
 * `expo`, and `ios/` and `android/` are either absent or ignored by git.
 */
export function isExpoCng(root: string): boolean {
  if (!detectFramework(root).expo) return false
  const ignore = existsSync(join(root, '.gitignore')) ? readFileSync(join(root, '.gitignore'), 'utf8') : ''
  const ignored = (folder: string) => ignore.split('\n').some((line) => new RegExp(`^/?${folder}/?$`).test(line.trim()))
  return ['ios', 'android'].every((folder) => !existsSync(join(root, folder)) || ignored(folder))
}

export async function readAppJson(root: string): Promise<AppJson> {
  const raw = (await Bun.file(join(root, 'app.json')).json()) as Record<string, unknown>
  const ios = (raw.ios ?? {}) as Record<string, unknown>
  if (typeof raw.name !== 'string' || raw.name.length === 0) throw new CliError('app.json has no name')
  return {
    name: raw.name,
    entry: typeof raw.entry === 'string' && raw.entry ? raw.entry : 'src/index.tsx',
    reactCompiler: typeof raw.reactCompiler === 'boolean' ? raw.reactCompiler : true,
    iosProject: typeof ios.project === 'string' && ios.project ? ios.project : 'ios/NitroUI.xcodeproj',
  }
}

/** The installed `react-native`'s version, or null when it is not installed. */
export function installedReactNativeVersion(root: string): string | null {
  for (let dir = root; ; dir = dirname(dir)) {
    const pkg = readJsonFile(join(dir, 'node_modules', 'react-native', 'package.json'))
    if (pkg !== null) return typeof pkg.version === 'string' ? pkg.version : null
    if (dirname(dir) === dir) return null
  }
}

export function torqJsonPath(root: string): string {
  return join(root, 'torq.json')
}

/**
 * Refuses an address that is not `https:`, because every request to it carries a bearer token. Loopback hosts may use
 * `http:` for a server on this machine.
 */
function requireSecureUrl(field: string, value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new CliError(`torq.json: ${field} is not a URL: ${JSON.stringify(value)}`)
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return
  throw new CliError(
    `torq.json: ${field} must be an https:// address (http:// is allowed only for localhost), because the CLI sends your token to it`,
  )
}

export async function readTorqConfig(root: string): Promise<TorqConfig> {
  const file = Bun.file(torqJsonPath(root))
  if (!(await file.exists())) throw new CliError('torq.json not found. Run `torq init` first')
  const raw = (await file.json()) as Record<string, unknown>
  const { appId, channel, server, workerName, console: consoleUrl, target, signedAnswers, minStatementSeq } = raw
  const { framework, nativeSalt, bundle, publicKeys, sim } = raw
  if (typeof appId !== 'string' || !SLUG.test(appId)) throw new CliError('torq.json: appId must match [a-z0-9-]{1,64}')
  if (typeof channel !== 'string' || !SLUG.test(channel)) {
    throw new CliError('torq.json: channel must match [a-z0-9-]{1,64}')
  }
  if (server !== null && typeof server !== 'string') throw new CliError('torq.json: server must be a string or null')
  if (typeof workerName !== 'string' || !workerName) throw new CliError('torq.json: workerName must be a string')
  if (consoleUrl !== undefined && consoleUrl !== null && typeof consoleUrl !== 'string') {
    throw new CliError('torq.json: console must be a string')
  }
  if (target !== undefined && target !== 'cloudflare' && target !== 'docker') {
    throw new CliError('torq.json: target must be "cloudflare" or "docker"')
  }
  if (signedAnswers !== undefined && typeof signedAnswers !== 'boolean') {
    throw new CliError('torq.json: signedAnswers must be true or false')
  }
  if (
    minStatementSeq !== undefined &&
    (typeof minStatementSeq !== 'number' ||
      !Number.isInteger(minStatementSeq) ||
      minStatementSeq < 0 ||
      minStatementSeq > MAX_STATEMENT_SEQ)
  ) {
    throw new CliError('torq.json: minStatementSeq must be an integer from 0 to 2147483647')
  }
  if (framework !== undefined && framework !== 'nitro-ui' && framework !== 'react-native') {
    throw new CliError('torq.json: framework must be "nitro-ui" or "react-native"')
  }
  if (nativeSalt !== undefined && (typeof nativeSalt !== 'string' || nativeSalt === '')) {
    throw new CliError('torq.json: nativeSalt must be a non-empty string')
  }
  if (server) requireSecureUrl('server', server)
  if (consoleUrl) requireSecureUrl('console', consoleUrl)
  return {
    appId,
    channel,
    server: server ? server.replace(/\/+$/, '') : null,
    workerName,
    ...(consoleUrl ? { console: consoleUrl.replace(/\/+$/, '') } : {}),
    ...(target ? { target } : {}),
    ...(signedAnswers !== undefined ? { signedAnswers } : {}),
    ...(minStatementSeq !== undefined ? { minStatementSeq } : {}),
    ...(framework !== undefined ? { framework } : {}),
    ...(nativeSalt !== undefined ? { nativeSalt } : {}),
    ...(bundle !== undefined ? { bundle: parseBundle(bundle) } : {}),
    ...(publicKeys !== undefined ? { publicKeys: parsePublicKeys(publicKeys) } : {}),
    ...(sim !== undefined ? { sim: parseSim(sim) } : {}),
  }
}

/** `"sim": { "keystore": "<file>", "alias": "<name>" }`: both or neither, and no password. */
function parseSim(value: unknown): NonNullable<TorqConfig['sim']> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError('torq.json: sim must be an object')
  }
  const settings = value as Record<string, unknown>
  for (const key of Object.keys(settings)) {
    if (key !== 'keystore' && key !== 'alias') throw new CliError(`torq.json: sim: unknown setting "${key}"`)
    if (typeof settings[key] !== 'string' || settings[key] === '') {
      throw new CliError(`torq.json: sim.${key} must be a non-empty string`)
    }
  }
  if ((settings.keystore === undefined) !== (settings.alias === undefined)) {
    throw new CliError('torq.json: sim needs both keystore and alias, or neither')
  }
  return settings as NonNullable<TorqConfig['sim']>
}

const BUNDLE_KEYS = ['entryFile', 'config', 'extraArgs', 'hermesFlags']

function parseBundleSettings(platform: string, value: unknown): BundleSettings {
  const where = `torq.json: bundle.${platform}`
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError(`${where} must be an object`)
  }
  const settings = value as Record<string, unknown>
  for (const key of Object.keys(settings)) {
    if (!BUNDLE_KEYS.includes(key)) throw new CliError(`${where}: unknown setting "${key}"`)
  }
  for (const key of ['entryFile', 'config'] as const) {
    if (settings[key] !== undefined && (typeof settings[key] !== 'string' || settings[key] === '')) {
      throw new CliError(`${where}.${key} must be a non-empty string`)
    }
  }
  for (const key of ['extraArgs', 'hermesFlags'] as const) {
    const list = settings[key]
    if (list !== undefined && (!Array.isArray(list) || list.some((item) => typeof item !== 'string'))) {
      throw new CliError(`${where}.${key} must be a list of strings`)
    }
  }
  return settings as BundleSettings
}

function parseBundle(value: unknown): NonNullable<TorqConfig['bundle']> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError('torq.json: bundle must be an object with ios and android settings')
  }
  const platforms = value as Record<string, unknown>
  for (const key of Object.keys(platforms)) {
    if (key !== 'ios' && key !== 'android') throw new CliError(`torq.json: bundle has unknown platform "${key}"`)
  }
  return {
    ...(platforms.ios !== undefined ? { ios: parseBundleSettings('ios', platforms.ios) } : {}),
    ...(platforms.android !== undefined ? { android: parseBundleSettings('android', platforms.android) } : {}),
  }
}

/** A key line: the key id (8 hex characters) and the base64 of the SPKI DER, as `.torq/public-key.txt` holds them. */
const PUBLIC_KEY_LINE = /^[0-9a-f]{8}:[A-Za-z0-9+/]+={0,2}$/

function parsePublicKeys(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CliError('torq.json: publicKeys must be a list of "<keyId>:<base64 SPKI DER>" lines')
  }
  for (const line of value) {
    if (typeof line !== 'string' || !PUBLIC_KEY_LINE.test(line)) {
      throw new CliError(`torq.json: publicKeys line ${JSON.stringify(line)} is not "<keyId>:<base64 SPKI DER>"`)
    }
  }
  return value as string[]
}

export async function writeTorqConfig(
  root: string,
  config: TorqConfig,
  /** Create the file only if it does not exist: an existing torq.json (from a parallel `torq init`) throws EEXIST. */
  exclusive = false,
): Promise<void> {
  const text = `${JSON.stringify(config, null, 2)}\n`
  if (exclusive) await writeFile(torqJsonPath(root), text, { flag: 'wx' })
  else await Bun.write(torqJsonPath(root), text)
}

/** The first non-empty value of the variables, then the first non-empty file. Nothing found gives null. */
async function readSecret(
  root: string,
  ctx: Pick<Context, 'env'>,
  vars: string[],
  files: string[],
): Promise<string | null> {
  for (const name of vars) {
    const value = ctx.env[name]?.trim()
    if (value) return value
  }
  for (const name of files) {
    const file = Bun.file(join(root, name))
    if (await file.exists()) {
      const text = (await file.text()).trim()
      if (text) return text
    }
  }
  return null
}

/** The admin token from `TORQ_ADMIN_TOKEN`, then `.torq/admin-token`, or null when neither has one. */
export async function findAdminToken(root: string, ctx: Pick<Context, 'env'>): Promise<string | null> {
  return readSecret(root, ctx, ['TORQ_ADMIN_TOKEN'], ['.torq/admin-token'])
}

/**
 * Throws when `TORQ_ADMIN_TOKEN` and `.torq/admin-token` both hold a token and they differ. `torq deploy` stores the
 * environment's one on the server, so a stale variable would put an old token over the file's. Neither value is printed.
 */
export async function refuseAdminTokenConflict(root: string, ctx: Pick<Context, 'env'>): Promise<void> {
  const fromEnv = ctx.env.TORQ_ADMIN_TOKEN?.trim()
  if (!fromEnv) return
  const file = Bun.file(join(root, '.torq/admin-token'))
  if (!(await file.exists())) return
  const fromFile = (await file.text()).trim()
  if (fromFile && fromFile !== fromEnv) {
    throw new CliError(
      "TORQ_ADMIN_TOKEN in the environment differs from .torq/admin-token, and deploy would set the environment's " +
        'one on the server. Unset TORQ_ADMIN_TOKEN, or update it to the token in .torq/admin-token. ' +
        '`--rotate-admin-token` makes a new token and ignores the variable',
    )
  }
}

/**
 * The admin token alone: `TORQ_ADMIN_TOKEN`, then `.torq/admin-token`. `torq console claim` and `recover` use it,
 * because only the admin token can make an owner link.
 */
export async function readAdminTokenOnly(root: string, ctx: Pick<Context, 'env'>): Promise<string> {
  const token = await findAdminToken(root, ctx)
  if (token) return token
  throw new CliError('no admin token: set TORQ_ADMIN_TOKEN or run `torq deploy` to create .torq/admin-token')
}

/**
 * What the CLI sends to the server: `TORQ_TOKEN`, then `.torq/token`, then the admin token (`TORQ_ADMIN_TOKEN`, then
 * `.torq/admin-token`). A personal or service token, when there is one, wins over the admin token.
 */
export async function readCredential(root: string, ctx: Pick<Context, 'env'>): Promise<string> {
  const token = await readSecret(root, ctx, ['TORQ_TOKEN'], ['.torq/token'])
  return token ?? readAdminTokenOnly(root, ctx)
}

export async function readPrivateKey(root: string, ctx: Pick<Context, 'env'>): Promise<string> {
  const fromEnv = ctx.env.TORQ_PRIVATE_KEY
  if (fromEnv?.trim()) return fromEnv.replace(/\\n/g, '\n')
  const file = Bun.file(join(root, '.torq/private-key.pem'))
  if (await file.exists()) return file.text()
  throw new CliError('no signing key: set TORQ_PRIVATE_KEY or run `torq init` to create .torq/private-key.pem')
}

function keyLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * Lines of `<keyId>:<base64 SPKI DER>`: the primary key from `.torq/public-key.txt`, then the backup
 * from `.torq/backup-public-key.txt` when it exists (projects made before the backup key have none).
 */
export async function readPublicKeys(root: string): Promise<string[]> {
  const file = Bun.file(join(root, '.torq/public-key.txt'))
  if (!(await file.exists())) throw new CliError('.torq/public-key.txt not found. Run `torq init` first')
  const keys = keyLines(await file.text())
  const backup = Bun.file(join(root, '.torq/backup-public-key.txt'))
  if (await backup.exists()) {
    for (const line of keyLines(await backup.text())) if (!keys.includes(line)) keys.push(line)
  }
  return keys
}

/** Server URL and token, or an error that says what is missing. */
export async function requireServer(
  root: string,
  config: TorqConfig,
  ctx: Context,
): Promise<{ server: string; token: string }> {
  if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
  return { server: config.server, token: await readCredential(root, ctx) }
}

/**
 * Makes sure the app's `.gitignore` lists `.torq/`, which holds the signing keys and the tokens. Returns true when it
 * had to add the line.
 */
export async function ensureGitignored(root: string): Promise<boolean> {
  const gitignore = Bun.file(join(root, '.gitignore'))
  const existing = (await gitignore.exists()) ? await gitignore.text() : ''
  if (existing.split('\n').some((line) => line.trim() === '.torq/' || line.trim() === '.torq')) return false
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
  await Bun.write(gitignore, `${prefix}.torq/\n`)
  return true
}
