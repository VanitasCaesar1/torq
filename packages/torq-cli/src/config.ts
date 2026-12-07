import { existsSync } from 'node:fs'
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

/** The nearest folder at or above `cwd` that holds `app.json`. */
export function findAppRoot(cwd: string): string {
  let dir = cwd
  for (;;) {
    if (existsSync(join(dir, 'app.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) throw new CliError('no app.json found in this folder or any folder above it')
    dir = parent
  }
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

export function torqJsonPath(root: string): string {
  return join(root, 'torq.json')
}

export async function readTorqConfig(root: string): Promise<TorqConfig> {
  const file = Bun.file(torqJsonPath(root))
  if (!(await file.exists())) throw new CliError('torq.json not found. Run `torq init` first')
  const raw = (await file.json()) as Record<string, unknown>
  const { appId, channel, server, workerName, console: consoleUrl, target, signedAnswers, minStatementSeq } = raw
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
  return {
    appId,
    channel,
    server: server ? server.replace(/\/+$/, '') : null,
    workerName,
    ...(consoleUrl ? { console: consoleUrl.replace(/\/+$/, '') } : {}),
    ...(target ? { target } : {}),
    ...(signedAnswers !== undefined ? { signedAnswers } : {}),
    ...(minStatementSeq !== undefined ? { minStatementSeq } : {}),
  }
}

export async function writeTorqConfig(root: string, config: TorqConfig): Promise<void> {
  await Bun.write(torqJsonPath(root), `${JSON.stringify(config, null, 2)}\n`)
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
