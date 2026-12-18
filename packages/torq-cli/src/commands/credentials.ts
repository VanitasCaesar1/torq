import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { readFile, realpath, rm } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { stringOption, type ParsedCommand } from '../args'
import { findAppRoot } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { recoverSessions } from '../ship/session'
import {
  MAX_EXPORT_BYTES,
  packStore,
  readStore,
  registerFileSecrets,
  storeDir,
  writeStore,
  type Store,
  type StorePlatform,
} from '../ship/store'

const ASC_FILE = 'asc-upload.json'
const PLAY_FILE = 'play.json'

/** What `torq credentials remove <kind>` can delete in this release. */
const KINDS = {
  'asc-key': { platform: 'ios', file: ASC_FILE },
  'play-key': { platform: 'android', file: PLAY_FILE },
} as const satisfies Record<string, { platform: StorePlatform; file: string }>

type Kind = keyof typeof KINDS
const isKind = (value: string): value is Kind => Object.hasOwn(KINDS, value)

export interface CredentialItem {
  platform: StorePlatform
  kind: Kind
  /** The key id (Apple) or the private key's id (Google). */
  keyId: string | null
  issuerId?: string
  clientEmail?: string
  /** SHA-256 of the public key, in hex. */
  fingerprint: string | null
  /** An ISO date when the item expires, where the store says so. Neither key here does. */
  expires: string | null
  source: 'variable' | 'folder'
}

/** SHA-256 of the key's public half (its SPKI), in hex. */
const fingerprintOf = (key: KeyObject): string =>
  createHash('sha256')
    .update(createPublicKey(key).export({ type: 'spki', format: 'der' }))
    .digest('hex')

async function readInput(ctx: Context, flag: string, path: string | undefined): Promise<string> {
  if (path === undefined || path === '') throw new CliError(`${flag} is required`)
  try {
    return await readFile(resolve(ctx.cwd, path), 'utf8')
  } catch {
    throw new CliError(`cannot read the file given to ${flag}`)
  }
}

/** The private key in `pem`, when it is an EC P-256 key. */
function ecP256Key(pem: string): KeyObject {
  let key: KeyObject
  try {
    key = createPrivateKey(pem)
  } catch {
    throw new CliError('the .p8 file is not a private key')
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
    throw new CliError('the .p8 file is not a P-256 private key, which is what App Store Connect issues')
  return key
}

async function importAscKey(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const keyId = stringOption(parsed.values['key-id'])
  const issuerId = stringOption(parsed.values['issuer-id'])
  if (keyId === undefined || issuerId === undefined) throw new CliError('--key-id and --issuer-id are required')
  if (!/^[A-Za-z0-9]{10}$/.test(keyId)) throw new CliError('--key-id is the 10-character id of the key')
  if (!/^[0-9a-fA-F-]{36}$/.test(issuerId)) throw new CliError('--issuer-id is the issuer UUID on the Keys page')
  const pem = (await readInput(ctx, '--p8', stringOption(parsed.values.p8))).trim()
  ctx.registerSecret?.(pem)
  ecP256Key(pem)
  const content = JSON.stringify({ keyId, issuerId, privateKey: `${pem}\n` }, null, 2)
  registerFileSecrets(ASC_FILE, Buffer.from(content), (value) => ctx.registerSecret?.(value))
  await writeStore(root, 'ios', { [ASC_FILE]: content })
  ctx.out(`Stored the App Store Connect key ${keyId} in ${relative(root, join(storeDir(root, 'ios'), ASC_FILE))}`)
}

/** The service account's fields, after checking them. */
function playAccount(text: string): { client_email: string; private_key: string; private_key_id: string | null } {
  let value: Record<string, unknown>
  try {
    value = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new CliError('the service account file is not valid JSON')
  }
  if (value === null || typeof value !== 'object' || value.type !== 'service_account')
    throw new CliError('the file is not a Google service account key: its "type" is not "service_account"')
  if (typeof value.client_email !== 'string' || !value.client_email.includes('@'))
    throw new CliError('the service account file has no client_email')
  if (typeof value.private_key !== 'string') throw new CliError('the service account file has no private_key')
  let key: KeyObject
  try {
    key = createPrivateKey(value.private_key)
  } catch {
    throw new CliError('the private_key in the service account file is not a private key')
  }
  if (key.asymmetricKeyType !== 'rsa')
    throw new CliError('the private_key in the service account file is not an RSA key')
  return {
    client_email: value.client_email,
    private_key: value.private_key,
    private_key_id: typeof value.private_key_id === 'string' ? value.private_key_id : null,
  }
}

async function importPlayKey(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const text = await readInput(ctx, '--json-key', stringOption(parsed.values['json-key']))
  const account = playAccount(text)
  registerFileSecrets(PLAY_FILE, Buffer.from(text), (value) => ctx.registerSecret?.(value))
  await writeStore(root, 'android', { [PLAY_FILE]: text })
  ctx.out(
    `Stored the Play service account ${account.client_email} in ${relative(root, join(storeDir(root, 'android'), PLAY_FILE))}`,
  )
}

/** What is in a store, without any secret: ids, emails and fingerprints. */
function itemsOf(store: Store): CredentialItem[] {
  const items: CredentialItem[] = []
  const asc = store.files.get(ASC_FILE)
  if (asc !== undefined) {
    let item: CredentialItem = {
      platform: 'ios',
      kind: 'asc-key',
      keyId: null,
      fingerprint: null,
      expires: null,
      source: store.source,
    }
    try {
      const value = JSON.parse(asc.toString('utf8')) as { keyId?: string; issuerId?: string; privateKey?: string }
      item = {
        ...item,
        keyId: value.keyId ?? null,
        ...(value.issuerId === undefined ? {} : { issuerId: value.issuerId }),
        fingerprint: fingerprintOf(createPrivateKey(value.privateKey ?? '')),
      }
    } catch {}
    items.push(item)
  }
  const play = store.files.get(PLAY_FILE)
  if (play !== undefined) {
    let item: CredentialItem = {
      platform: 'android',
      kind: 'play-key',
      keyId: null,
      fingerprint: null,
      expires: null,
      source: store.source,
    }
    try {
      const account = playAccount(play.toString('utf8'))
      item = {
        ...item,
        keyId: account.private_key_id,
        clientEmail: account.client_email,
        fingerprint: fingerprintOf(createPrivateKey(account.private_key)),
      }
    } catch {}
    items.push(item)
  }
  return items
}

/** Warns when the project is in a folder that a cloud service copies: the store would be copied with it. */
async function syncedFolderWarning(root: string): Promise<string | null> {
  const real = await realpath(root).catch(() => root)
  const parts = real.split(sep)
  const iCloud = real.includes(`${sep}Library${sep}Mobile Documents${sep}`)
  const dropbox = parts.some((part) => part === 'Dropbox' || part.startsWith('Dropbox ('))
  if (!iCloud && !dropbox) return null
  return `this project is inside ${iCloud ? 'iCloud Drive' : 'Dropbox'}, which copies .torq/store/ to the cloud. Move the project out of it, or keep your credentials elsewhere`
}

async function list(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const items: CredentialItem[] = []
  for (const platform of ['ios', 'android'] as const)
    items.push(...itemsOf(await readStore(root, platform, ctx.env, (value) => ctx.registerSecret?.(value))))
  const warnings: string[] = []
  const synced = await syncedFolderWarning(root)
  if (synced !== null) warnings.push(synced)
  if (parsed.values.json === true) {
    ctx.out(JSON.stringify({ items, warnings }))
    return
  }
  for (const warning of warnings) ctx.err(`torq: warning: ${warning}`)
  if (items.length === 0) {
    ctx.out('No credentials are stored. Import a key with `torq credentials import-asc-key` or `import-play-key`.')
    return
  }
  for (const item of items) {
    const who = item.kind === 'play-key' ? (item.clientEmail ?? 'unreadable') : `issuer ${item.issuerId ?? 'unknown'}`
    ctx.out(
      `${item.platform}  ${item.kind}  ${item.keyId ?? '-'}  ${who}  fingerprint ${item.fingerprint?.slice(0, 16) ?? 'unreadable'}  expires ${item.expires ?? 'never'}  (${item.source})`,
    )
  }
}

async function exportCi(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const platform = stringOption(parsed.values.ci)
  if (platform !== 'ios' && platform !== 'android') throw new CliError('export needs --ci ios or --ci android')
  if (ctx.stdoutIsTerminal === true)
    throw new CliError(
      `refusing to print credentials to a terminal. Pipe them, for example: torq credentials export --ci ${platform} | gh secret set TORQ_STORE_${platform.toUpperCase()}`,
    )
  // The value is gzip and base64, and holds no secret as it is read, so nothing is registered for the masker.
  const store = await readStore(root, platform, ctx.env)
  if (store.files.size === 0) throw new CliError(`no ${platform} credentials are stored`)
  const value = packStore(store)
  if (value.length > MAX_EXPORT_BYTES)
    throw new CliError(
      `the ${platform} value is ${value.length} bytes, over GitHub's limit of ${MAX_EXPORT_BYTES} for a secret`,
    )
  ctx.out(value)
}

async function remove(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const kind = parsed.positionals[0] ?? ''
  if (!isKind(kind)) throw new CliError(`unknown kind "${kind.slice(0, 40)}". Kinds: ${Object.keys(KINDS).join(', ')}`)
  const { platform, file } = KINDS[kind]
  const path = join(storeDir(root, platform), file)
  const present = await Bun.file(path).exists()
  if (!present) throw new CliError(`no ${kind} is stored in .torq/store/${platform}/`)
  await rm(path)
  ctx.out(`Removed the ${kind} from .torq/store/${platform}/`)
}

/** `torq credentials import-asc-key | import-play-key | list | export | remove`. Hidden until Ship is released. */
export async function runCredentials(ctx: Context, parsed: ParsedCommand): Promise<number> {
  const root = findAppRoot(ctx.cwd)
  // A crashed run may have left a temporary folder with unpacked credentials.
  const recovered = await recoverSessions(ctx.env).catch(() => [])
  if (recovered.length > 0) ctx.err(`torq: removed ${recovered.length} temporary folder(s) left by an earlier run`)
  switch (parsed.subcommand) {
    case 'import-asc-key':
      await importAscKey(ctx, root, parsed)
      return 0
    case 'import-play-key':
      await importPlayKey(ctx, root, parsed)
      return 0
    case 'list':
      await list(ctx, root, parsed)
      return 0
    case 'export':
      await exportCi(ctx, root, parsed)
      return 0
    case 'remove':
      await remove(ctx, root, parsed)
      return 0
    default:
      throw new CliError(
        'expected a subcommand. Usage: torq credentials <import-asc-key|import-play-key|list|export|remove>',
      )
  }
}
