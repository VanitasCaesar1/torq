import { createHash, createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto'
import { readFile, realpath, rm } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { stringOption, stringsOption, type ParsedCommand } from '../args'
import { detectFramework, findAppRoot } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import {
  readKeystore,
  readP12,
  readProfile,
  type CertificateFacts,
  type KeystoreFacts,
  type ProfileFacts,
} from '../ship/certs'
import { findProject, readTargets } from '../ship/build-ios'
import { prepareProject } from '../ship/project'
import { closeSession, openSession, recoverSessions } from '../ship/session'
import { AppleClient, AppleError, type AppleKey } from '../ship/stores/apple'
import {
  checkBundleIds,
  createIdentity,
  entitlementKeys,
  isCertificateLimit,
  planCertificate,
  replaceProfiles,
} from '../ship/stores/apple-setup'
import { checkXcode } from '../ship/xcode'
import type { ShipBuildDeps } from './build'
import {
  MAX_EXPORT_BYTES,
  materialise,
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
const P12_FILE = 'distribution.p12'
const DISTRIBUTION_FILE = 'distribution.json'
const KEYSTORE_FILE = 'upload.jks'
const UPLOAD_FILE = 'upload.json'
const PROFILES = 'profiles'
const PROFILE_SUFFIX = '.mobileprovision'
/** A certificate or profile that expires within this many days is warned about by `list`. */
const WARN_DAYS = 30

/** What `torq credentials remove <kind>` can delete. `ios-profile <bundle id>` is handled apart: it names a file. */
const KINDS = {
  'asc-key': { platform: 'ios', files: [ASC_FILE] },
  'play-key': { platform: 'android', files: [PLAY_FILE] },
  'ios-distribution': { platform: 'ios', files: [P12_FILE, DISTRIBUTION_FILE] },
  'android-keystore': { platform: 'android', files: [KEYSTORE_FILE, UPLOAD_FILE] },
} as const satisfies Record<string, { platform: StorePlatform; files: readonly string[] }>

type Kind = keyof typeof KINDS | 'ios-profile'
const isKind = (value: string): value is Kind => Object.hasOwn(KINDS, value) || value === 'ios-profile'

export interface CredentialItem {
  platform: StorePlatform
  kind: Kind
  /** The key id (Apple) or the private key's id (Google). */
  keyId: string | null
  issuerId?: string
  clientEmail?: string
  /** SHA-256 of the public key, in hex. */
  fingerprint: string | null
  /** An ISO date when the item expires, where the store says so. The two upload keys do not. */
  expires: string | null
  source: 'variable' | 'folder'
  /** A certificate's subject. */
  subject?: string
  /** The Apple team id of a certificate or profile. */
  team?: string | null
  serial?: string
  /** A profile's bundle id. */
  bundleId?: string
  profileType?: ProfileFacts['type']
  /** A keystore's alias. */
  alias?: string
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

function checkAscIds(keyId: string, issuerId: string): void {
  if (!/^[A-Za-z0-9]{10}$/.test(keyId)) throw new CliError('--key-id is the 10-character id of the key')
  if (!/^[0-9a-fA-F-]{36}$/.test(issuerId)) throw new CliError('--issuer-id is the issuer UUID on the Keys page')
}

async function importAscKey(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const keyId = stringOption(parsed.values['key-id'])
  const issuerId = stringOption(parsed.values['issuer-id'])
  if (keyId === undefined || issuerId === undefined) throw new CliError('--key-id and --issuer-id are required')
  checkAscIds(keyId, issuerId)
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

async function readBytes(ctx: Context, flag: string, path: string | undefined): Promise<Buffer> {
  if (path === undefined || path === '') throw new CliError(`${flag} is required`)
  try {
    return await readFile(resolve(ctx.cwd, path))
  } catch {
    throw new CliError(`cannot read the file given to ${flag}`)
  }
}

/** A password from the environment variable `flag` names. The password is never a flag value. */
function passwordFrom(ctx: Context, flag: string, name: string | undefined): string {
  if (name === undefined || name === '') throw new CliError(`${flag} is required: the name of an environment variable`)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw new CliError(`${flag} takes the name of an environment variable, not a password`)
  const value = ctx.env[name]
  if (value === undefined) throw new CliError(`the environment variable named by ${flag} is not set`)
  ctx.registerSecret?.(value)
  return value
}

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]*$/
const isExpired = (iso: string): boolean => Date.parse(iso) <= Date.now()
const day = (iso: string): string => iso.slice(0, 10)

/** Checks an identity and its profiles together and returns the files to store. Nothing is written here. */
async function prepareIos(
  ctx: Context,
  p12: Buffer,
  p12Path: string,
  password: string,
  profiles: { bytes: Buffer; label: string }[],
): Promise<{ files: Record<string, Buffer | string>; certificate: CertificateFacts; bundleIds: string[] }> {
  if (profiles.length === 0) throw new CliError('--profile is required: give at least one .mobileprovision file')
  const { certificate, facts } = await readP12(p12Path, password, ctx.env)
  if (isExpired(facts.expires)) throw new CliError(`the certificate in the .p12 file expired on ${day(facts.expires)}`)
  const files: Record<string, Buffer | string> = {}
  const bundleIds: string[] = []
  for (const { bytes, label } of profiles) {
    const profile = readProfile(bytes)
    if (!BUNDLE_ID.test(profile.bundleId))
      throw new CliError(
        `${label} is for the app id "${profile.bundleId.slice(0, 60)}", not one bundle id; Torq needs an explicit one`,
      )
    if (isExpired(profile.expires)) throw new CliError(`${label} expired on ${day(profile.expires)}`)
    if (profile.team !== facts.team)
      throw new CliError(
        `${label} belongs to team ${profile.team ?? 'unknown'}, the certificate to team ${facts.team ?? 'unknown'}`,
      )
    if (!profile.certificates.some((cert) => cert.raw.equals(certificate.raw)))
      throw new CliError(`${label} does not trust the certificate in the .p12 file. Make a profile that includes it`)
    if (bundleIds.includes(profile.bundleId)) throw new CliError(`two profiles are for ${profile.bundleId}`)
    bundleIds.push(profile.bundleId)
    files[`${PROFILES}/${profile.bundleId}${PROFILE_SUFFIX}`] = bytes
  }
  files[P12_FILE] = p12
  files[DISTRIBUTION_FILE] = JSON.stringify(
    {
      password,
      subject: facts.subject,
      team: facts.team,
      serial: facts.serial,
      expires: facts.expires,
      sha1: facts.sha1,
      sha256: facts.sha256,
    },
    null,
    2,
  )
  return { files, certificate: facts, bundleIds }
}

async function prepareAndroid(
  ctx: Context,
  keystore: Buffer,
  keystorePath: string,
  alias: string,
  storePassword: string,
  keyPassword: string,
): Promise<{ files: Record<string, Buffer | string>; facts: KeystoreFacts }> {
  const facts = await readKeystore(keystorePath, alias, storePassword, keyPassword, ctx.env)
  if (isExpired(facts.expires)) throw new CliError(`the key "${alias}" expired on ${day(facts.expires)}`)
  return {
    files: {
      [KEYSTORE_FILE]: keystore,
      [UPLOAD_FILE]: JSON.stringify(
        { alias, storePassword, keyPassword, sha256: facts.sha256, expires: facts.expires },
        null,
        2,
      ),
    },
    facts,
  }
}

/** Registers every secret in files about to be stored, then stores them. A new identity replaces the old profiles. */
async function store(
  ctx: Context,
  root: string,
  platform: StorePlatform,
  files: Record<string, Buffer | string>,
): Promise<void> {
  for (const [path, content] of Object.entries(files))
    registerFileSecrets(path, Buffer.from(content), (value) => ctx.registerSecret?.(value))
  if (platform === 'ios' && P12_FILE in files)
    await rm(join(storeDir(root, 'ios'), PROFILES), { recursive: true, force: true })
  await writeStore(root, platform, files)
}

const stored = (root: string, platform: StorePlatform): string => relative(root, storeDir(root, platform))

function iosDone(ctx: Context, root: string, facts: CertificateFacts, bundleIds: string[]): void {
  ctx.out(
    `Stored the distribution certificate ${facts.commonName || facts.subject} (team ${facts.team ?? 'unknown'}, expires ${day(facts.expires)}) and ${bundleIds.length} profile(s) for ${bundleIds.join(', ')} in ${stored(root, 'ios')}`,
  )
}

function androidDone(ctx: Context, root: string, facts: KeystoreFacts): void {
  ctx.out(
    `Stored the upload keystore, alias ${facts.alias} (expires ${day(facts.expires)}), in ${stored(root, 'android')}`,
  )
}

async function importIos(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const p12Path = stringOption(parsed.values.p12)
  const p12 = await readBytes(ctx, '--p12', p12Path)
  const password = passwordFrom(ctx, '--password-env', stringOption(parsed.values['password-env']))
  const profiles = []
  for (const path of stringsOption(parsed.values.profile))
    profiles.push({
      bytes: await readBytes(ctx, '--profile', path),
      label: `the profile ${JSON.stringify(path.slice(-60))}`,
    })
  const { files, certificate, bundleIds } = await prepareIos(
    ctx,
    p12,
    resolve(ctx.cwd, p12Path as string),
    password,
    profiles,
  )
  await store(ctx, root, 'ios', files)
  iosDone(ctx, root, certificate, bundleIds)
}

/** The Admin key of `ios-setup`, from flags or `TORQ_ASC_ADMIN_*`. It stays in memory: nothing here writes it down. */
async function adminKey(ctx: Context, parsed: ParsedCommand): Promise<AppleKey> {
  const keyId = stringOption(parsed.values['key-id']) ?? ctx.env.TORQ_ASC_ADMIN_KEY_ID
  const issuerId = stringOption(parsed.values['issuer-id']) ?? ctx.env.TORQ_ASC_ADMIN_ISSUER_ID
  if (keyId === undefined || issuerId === undefined || keyId === '' || issuerId === '')
    throw new CliError(
      'the Admin key needs --key-id and --issuer-id (or TORQ_ASC_ADMIN_KEY_ID and TORQ_ASC_ADMIN_ISSUER_ID)',
    )
  checkAscIds(keyId, issuerId)
  const file = stringOption(parsed.values['admin-p8'])
  const text = file === undefined ? ctx.env.TORQ_ASC_ADMIN_P8 : await readInput(ctx, '--admin-p8', file)
  if (text === undefined || text.trim() === '')
    throw new CliError("the Admin key needs --admin-p8 <file> (or TORQ_ASC_ADMIN_P8, the file's contents)")
  const pem = text.trim()
  ctx.registerSecret?.(pem)
  ecP256Key(pem)
  const privateKey = `${pem}\n`
  ctx.registerSecret?.(privateKey)
  return { keyId, issuerId, privateKey }
}

/**
 * `ios-setup` (docs/designs/ship.md, D5, D6): the distribution certificate and a `Torq <bundle id>` App Store profile
 * for each target, stored the way `import-ios` stores them. Everything that only reads Apple runs first, so a stop
 * leaves Apple and `.torq/store/` as they were.
 */
async function iosSetup(
  ctx: Context,
  root: string,
  parsed: ParsedCommand,
  deps: { ship: ShipBuildDeps; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  const key = await adminKey(ctx, parsed)
  const register = (value: string): void => ctx.registerSecret?.(value)
  const client = new AppleClient(key, { fetch: ctx.fetch, sleep: deps.sleep, register })
  const { framework, expo } = detectFramework(root)
  const session = await openSession(ctx.env)
  try {
    // 1. The Xcode project and its targets, with the entitlements each asks for.
    await prepareProject({ root, framework, expo, platform: 'ios', env: ctx.env, run: deps.ship.run, log: ctx.err })
    await checkXcode(framework, ctx.env, deps.ship.tool)
    const targets = await readTargets(findProject(root, framework, undefined), ctx.env, deps.ship.tool)
    const needs = []
    for (const target of targets)
      needs.push({ bundleId: target.bundleId, keys: await entitlementKeys(target.entitlements) })

    // 2. What Apple holds and what is stored: reads only.
    const stored = await readStore(root, 'ios', ctx.env, register)
    const info = stored.files.get(DISTRIBUTION_FILE)
    let storedFacts: { serial: string; password: string } | null = null
    if (info !== undefined && stored.files.has(P12_FILE)) {
      try {
        const { serial, password } = JSON.parse(info.toString('utf8')) as Record<string, unknown>
        if (typeof serial === 'string' && typeof password === 'string') storedFacts = { serial, password }
      } catch {
        // A damaged record counts as nothing stored.
      }
    }
    const plan = planCertificate(await client.distributionCertificates(), storedFacts?.serial ?? null, {
      newCertificate: parsed.values['new-certificate'] === true,
    })
    const bundleIds = await checkBundleIds(client, needs)

    // 3. Writes: the certificate when the team has none, then the profiles.
    let certificateId: string
    let p12: Buffer
    let p12Path: string
    let password: string
    if (plan.action === 'reuse' && storedFacts !== null) {
      certificateId = plan.id
      p12 = stored.files.get(P12_FILE) as Buffer
      p12Path = join(await materialise(stored, session), P12_FILE)
      password = storedFacts.password
      ctx.err('Using the stored distribution certificate, which Apple still lists')
    } else {
      ctx.err(
        plan.action === 'create' && plan.others > 0
          ? `None of the team's ${plan.others} distribution certificate(s) is stored here: making another one on this machine, beside them`
          : 'The team has no distribution certificate: making one on this machine',
      )
      try {
        ;({ certificateId, p12, p12Path, password } = await createIdentity(client, {
          dir: session.dir,
          env: ctx.env,
          run: deps.ship.tool,
          register,
        }))
      } catch (error) {
        if (isCertificateLimit(error))
          throw new CliError(
            `${(error as Error).message}. Apple refused another distribution certificate: the team has as many as it may. Revoke one you no longer use in the developer portal (it invalidates that certificate's profiles), or import the one you hold with \`torq credentials import-ios\`. Nothing was stored`,
          )
        throw error
      }
    }
    const made = await replaceProfiles(client, certificateId, bundleIds)
    const {
      files,
      certificate,
      bundleIds: done,
    } = await prepareIos(
      ctx,
      p12,
      p12Path,
      password,
      made.map(({ bundleId, bytes }) => ({ bytes, label: `the profile for ${bundleId}` })),
    )
    await store(ctx, root, 'ios', files)
    iosDone(ctx, root, certificate, done)
  } catch (error) {
    if (error instanceof AppleError && (error.status === 401 || error.status === 403))
      throw new CliError(
        `${error.message}. The Admin key was refused: ios-setup needs a key with the Admin role (Users and Access, Integrations)`,
      )
    throw error
  } finally {
    await closeSession(session).catch(() => {})
  }
}

async function importAndroid(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const path = stringOption(parsed.values.keystore)
  const keystore = await readBytes(ctx, '--keystore', path)
  const alias = stringOption(parsed.values.alias)
  if (alias === undefined || alias === '') throw new CliError('--alias is required')
  const storePassword = passwordFrom(ctx, '--store-password-env', stringOption(parsed.values['store-password-env']))
  const keyEnv = stringOption(parsed.values['key-password-env'])
  const keyPassword = keyEnv === undefined ? storePassword : passwordFrom(ctx, '--key-password-env', keyEnv)
  const { files, facts } = await prepareAndroid(
    ctx,
    keystore,
    resolve(ctx.cwd, path as string),
    alias,
    storePassword,
    keyPassword,
  )
  await store(ctx, root, 'android', files)
  androidDone(ctx, root, facts)
}

/** A string field of a JSON object from an EAS file. */
function easString(value: unknown, where: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value === ''))
    throw new CliError(`credentials.json: ${where} must be a string`)
  return value
}

const easObject = (value: unknown, where: string): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new CliError(`credentials.json: ${where} must be an object`)
  return value as Record<string, unknown>
}

/** Imports EAS's `credentials.json`: `ios` is one target, or a map from Xcode target name to one; `android` is a keystore. */
async function importEas(ctx: Context, root: string, parsed: ParsedCommand): Promise<void> {
  const file = resolve(ctx.cwd, stringOption(parsed.values.file) ?? parsed.positionals[0] ?? 'credentials.json')
  let json: Record<string, unknown>
  try {
    json = easObject(JSON.parse(await readFile(file, 'utf8')), 'the file')
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError('cannot read credentials.json, or it is not valid JSON')
  }
  if (json.ios === undefined && json.android === undefined)
    throw new CliError('credentials.json has neither "ios" nor "android" credentials')
  const from = (path: unknown, where: string) => resolve(dirname(file), easString(path, where))

  let ios: Awaited<ReturnType<typeof prepareIos>> | null = null
  if (json.ios !== undefined) {
    const section = easObject(json.ios, '"ios"')
    const targets: [string, Record<string, unknown>][] =
      typeof section.provisioningProfilePath === 'string'
        ? [['ios', section]]
        : Object.entries(section).map(([name, value]) => [name, easObject(value, `"ios.${name}"`)])
    if (targets.length === 0) throw new CliError('credentials.json: "ios" has no targets')
    let identity: { path: string; bytes: Buffer; password: string } | null = null
    const profiles = []
    for (const [name, target] of targets) {
      const certificate = easObject(target.distributionCertificate, `"${name}.distributionCertificate"`)
      const path = from(certificate.path, `"${name}" distributionCertificate.path`)
      const password = easString(certificate.password, `"${name}" distributionCertificate.password`, true)
      ctx.registerSecret?.(password)
      const bytes = await readBytes(ctx, `"${name}" distributionCertificate.path`, path)
      if (identity === null) identity = { path, bytes, password }
      else if (!identity.bytes.equals(bytes) || identity.password !== password)
        throw new CliError(
          'credentials.json: the targets use different certificates. Torq stores one distribution certificate',
        )
      const profilePath = from(target.provisioningProfilePath, `"${name}" provisioningProfilePath`)
      profiles.push({
        bytes: await readBytes(ctx, `"${name}" provisioningProfilePath`, profilePath),
        label: `the profile of target ${name}`,
      })
    }
    const first = identity as { path: string; bytes: Buffer; password: string }
    ios = await prepareIos(ctx, first.bytes, first.path, first.password, profiles)
  }

  let android: Awaited<ReturnType<typeof prepareAndroid>> | null = null
  if (json.android !== undefined) {
    const keystore = easObject(easObject(json.android, '"android"').keystore, '"android.keystore"')
    const path = from(keystore.keystorePath, '"android.keystore.keystorePath"')
    const storePassword = easString(keystore.keystorePassword, '"android.keystore.keystorePassword"', true)
    const keyPassword =
      keystore.keyPassword === undefined
        ? storePassword
        : easString(keystore.keyPassword, '"android.keystore.keyPassword"', true)
    ctx.registerSecret?.(storePassword)
    ctx.registerSecret?.(keyPassword)
    android = await prepareAndroid(
      ctx,
      await readBytes(ctx, '"android.keystore.keystorePath"', path),
      path,
      easString(keystore.keyAlias, '"android.keystore.keyAlias"'),
      storePassword,
      keyPassword,
    )
  }
  // Both are checked before either is written, so a bad file imports nothing.
  if (ios !== null) {
    await store(ctx, root, 'ios', ios.files)
    iosDone(ctx, root, ios.certificate, ios.bundleIds)
  }
  if (android !== null) {
    await store(ctx, root, 'android', android.files)
    androidDone(ctx, root, android.facts)
  }
}

/** What is in a store, without any secret: ids, emails and fingerprints. */
export function itemsOf(store: Store): CredentialItem[] {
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
  const json = (file: string): Record<string, unknown> | null => {
    const content = store.files.get(file)
    if (content === undefined) return null
    try {
      return JSON.parse(content.toString('utf8')) as Record<string, unknown>
    } catch {
      return {}
    }
  }
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
  const distribution = json(DISTRIBUTION_FILE)
  if (distribution !== null)
    items.push({
      platform: 'ios',
      kind: 'ios-distribution',
      keyId: null,
      subject: text(distribution.subject) ?? undefined,
      team: text(distribution.team),
      serial: text(distribution.serial) ?? undefined,
      fingerprint: text(distribution.sha256),
      expires: text(distribution.expires),
      source: store.source,
    })
  for (const [path, content] of [...store.files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!path.startsWith(`${PROFILES}/`) || !path.endsWith(PROFILE_SUFFIX)) continue
    const item: CredentialItem = {
      platform: 'ios',
      kind: 'ios-profile',
      keyId: null,
      fingerprint: null,
      expires: null,
      source: store.source,
    }
    try {
      const profile = readProfile(content)
      Object.assign(item, {
        bundleId: profile.bundleId,
        team: profile.team,
        profileType: profile.type,
        expires: profile.expires,
      })
    } catch {}
    items.push(item)
  }
  const upload = json(UPLOAD_FILE)
  if (upload !== null)
    items.push({
      platform: 'android',
      kind: 'android-keystore',
      keyId: null,
      alias: text(upload.alias) ?? undefined,
      fingerprint: text(upload.sha256),
      expires: text(upload.expires),
      source: store.source,
    })
  return items
}

/** A line for each stored certificate, profile or key that has expired or expires within 30 days. */
export function expiryWarnings(items: CredentialItem[]): string[] {
  const warnings: string[] = []
  for (const item of items) {
    if (item.expires === null) continue
    const days = Math.floor((Date.parse(item.expires) - Date.now()) / 86_400_000)
    if (days >= WARN_DAYS) continue
    const name = item.bundleId ?? item.alias ?? item.subject ?? item.kind
    warnings.push(
      `the ${item.kind} ${name} ${days < 0 ? 'expired' : 'expires'} on ${day(item.expires)}${days < 0 ? '' : ` (in ${days} day(s))`}`,
    )
  }
  return warnings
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
  const warnings: string[] = expiryWarnings(items)
  const synced = await syncedFolderWarning(root)
  if (synced !== null) warnings.push(synced)
  if (parsed.values.json === true) {
    ctx.out(JSON.stringify({ items, warnings }))
    return
  }
  for (const warning of warnings) ctx.err(`torq: warning: ${warning}`)
  if (items.length === 0) {
    ctx.out(
      'No credentials are stored. Import one with `torq credentials import-asc-key`, `import-play-key`, `import-ios`, `import-android` or `import-eas`.',
    )
    return
  }
  for (const item of items) {
    const fingerprint = `fingerprint ${item.fingerprint?.slice(0, 16) ?? 'unreadable'}`
    const expires = `expires ${item.expires === null ? 'never' : day(item.expires)}`
    if (item.kind === 'ios-distribution')
      ctx.out(
        `${item.platform}  ${item.kind}  ${item.subject ?? 'unreadable'}  team ${item.team ?? '-'}  serial ${item.serial ?? '-'}  ${fingerprint}  ${expires}  (${item.source})`,
      )
    else if (item.kind === 'ios-profile')
      ctx.out(
        `${item.platform}  ${item.kind}  ${item.bundleId ?? 'unreadable'}  team ${item.team ?? '-'}  ${item.profileType ?? '-'}  ${item.expires === null ? 'expires unknown' : expires}  (${item.source})`,
      )
    else if (item.kind === 'android-keystore')
      ctx.out(
        `${item.platform}  ${item.kind}  alias ${item.alias ?? 'unreadable'}  ${fingerprint}  ${expires}  (${item.source})`,
      )
    else {
      const who = item.kind === 'play-key' ? (item.clientEmail ?? 'unreadable') : `issuer ${item.issuerId ?? 'unknown'}`
      ctx.out(
        `${item.platform}  ${item.kind}  ${item.keyId ?? '-'}  ${who}  ${fingerprint}  ${expires}  (${item.source})`,
      )
    }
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
  if (!isKind(kind))
    throw new CliError(
      `unknown kind "${kind.slice(0, 40)}". Kinds: ${[...Object.keys(KINDS), 'ios-profile <bundle id>'].join(', ')}`,
    )
  let platform: StorePlatform
  let files: readonly string[]
  if (kind === 'ios-profile') {
    const bundleId = parsed.positionals[1] ?? ''
    if (!BUNDLE_ID.test(bundleId))
      throw new CliError('ios-profile needs the bundle id: torq credentials remove ios-profile <bundle id>')
    platform = 'ios'
    files = [`${PROFILES}/${bundleId}${PROFILE_SUFFIX}`]
  } else {
    ;({ platform, files } = KINDS[kind])
  }
  const present = []
  for (const file of files) if (await Bun.file(join(storeDir(root, platform), file)).exists()) present.push(file)
  if (present.length === 0) throw new CliError(`no ${kind} is stored in .torq/store/${platform}/`)
  for (const file of present) await rm(join(storeDir(root, platform), file))
  ctx.out(`Removed the ${kind} from .torq/store/${platform}/`)
}

/** `torq credentials import-asc-key | import-play-key | import-ios | ios-setup | import-android | import-eas | list | export | remove`. */
export async function runCredentials(
  ctx: Context,
  parsed: ParsedCommand,
  deps: { ship: ShipBuildDeps; sleep: (ms: number) => Promise<void> },
): Promise<number> {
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
    case 'import-ios':
      await importIos(ctx, root, parsed)
      return 0
    case 'ios-setup':
      await iosSetup(ctx, root, parsed, deps)
      return 0
    case 'import-android':
      await importAndroid(ctx, root, parsed)
      return 0
    case 'import-eas':
      await importEas(ctx, root, parsed)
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
        'expected a subcommand. Usage: torq credentials <import-asc-key|import-play-key|import-ios|ios-setup|import-android|import-eas|list|export|remove>',
      )
  }
}
