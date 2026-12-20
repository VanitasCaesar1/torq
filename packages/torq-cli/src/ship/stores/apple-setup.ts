// The one-time iOS setup (docs/designs/ship.md, D6): the distribution certificate and one App Store profile per bundle
// id, made with the Admin App Store Connect key. Adapted from ShipDeck's `src/core/credentials/ios.ts` and Apple's
// public documentation (certificates, bundle ids and their capabilities, profiles); see ../PROVENANCE.md. This file
// never revokes a certificate and never changes a bundle id or a capability: the client refuses those requests too.
import { randomBytes } from 'node:crypto'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parsePlist } from '../../artifact/plist'
import { CliError } from '../../errors'
import { childEnvironment, P12_PASSWORD_VARIABLE, type Runner } from '../certs'
import { AppleError, normalSerial, type AppleCertificate, type AppleClient } from './apple'

/**
 * Entitlement keys that need a capability on the bundle id, and Apple's name for it. The list is small on purpose: a key
 * that is not here is not checked. Keychain sharing is not here because it needs no capability.
 */
export const ENTITLEMENT_CAPABILITIES: Readonly<Record<string, string>> = {
  'aps-environment': 'PUSH_NOTIFICATIONS',
  'com.apple.security.application-groups': 'APP_GROUPS',
  'com.apple.developer.associated-domains': 'ASSOCIATED_DOMAINS',
  'com.apple.developer.icloud-services': 'ICLOUD',
  'com.apple.developer.icloud-container-identifiers': 'ICLOUD',
  'com.apple.developer.ubiquity-kvstore-identifier': 'ICLOUD',
  'com.apple.developer.applesignin': 'APPLE_ID_AUTH',
  'com.apple.developer.in-app-payments': 'APPLE_PAY',
  'com.apple.developer.healthkit': 'HEALTHKIT',
  'com.apple.developer.homekit': 'HOMEKIT',
  'com.apple.developer.siri': 'SIRIKIT',
  'com.apple.developer.networking.wifi-info': 'ACCESS_WIFI_INFORMATION',
  'com.apple.developer.networking.networkextension': 'NETWORK_EXTENSIONS',
  'com.apple.developer.networking.vpn.api': 'PERSONAL_VPN',
  'com.apple.developer.nfc.readersession.formats': 'NFC_TAG_READING',
  'com.apple.developer.usernotifications.time-sensitive': 'TIME_SENSITIVE_NOTIFICATIONS',
  'com.apple.developer.usernotifications.communication': 'USERNOTIFICATIONS_COMMUNICATION',
  'com.apple.developer.game-center': 'GAME_CENTER',
  'inter-app-audio': 'INTER_APP_AUDIO',
}

/** The profile name Torq gives, and the only name it ever replaces. */
export const profileName = (bundleId: string): string => `Torq ${bundleId}`

/** The entitlement keys in a target's entitlements file. None when the target has no file. */
export async function entitlementKeys(file: string | null): Promise<string[]> {
  if (file === null) return []
  try {
    return Object.keys(parsePlist(new Uint8Array(await readFile(file))))
  } catch {
    throw new CliError(`the entitlements file ${JSON.stringify(file.slice(-80))} cannot be read as a property list`)
  }
}

/** Capability type to the entitlement that asks for it. */
export function requiredCapabilities(keys: string[]): Map<string, string> {
  const needed = new Map<string, string>()
  for (const key of keys) {
    const capability = ENTITLEMENT_CAPABILITIES[key]
    if (capability !== undefined && !needed.has(capability)) needed.set(capability, key)
  }
  return needed
}

/** `others` counts the team's live certificates that Torq cannot use, when it makes one beside them. */
export type CertificatePlan = { action: 'reuse'; id: string } | { action: 'create'; others: number }

/**
 * What to do about the certificate. Apple never returns a private key, so a certificate that is not stored cannot be
 * used: when the team has one and none stored matches, setup stops and asks for an import, unless `newCertificate`
 * asks for another certificate beside them (a team that signs with Xcode's cloud signing holds no private key to
 * import). A certificate that has expired does not count.
 */
export function planCertificate(
  listed: AppleCertificate[],
  storedSerial: string | null,
  { now = Date.now(), newCertificate = false }: { now?: number; newCertificate?: boolean } = {},
): CertificatePlan {
  const live = listed.filter((cert) => cert.expires === null || Date.parse(cert.expires) > now)
  if (live.length === 0) return { action: 'create', others: 0 }
  const match = storedSerial === null ? undefined : live.find((cert) => cert.serial === normalSerial(storedSerial))
  if (match !== undefined) return { action: 'reuse', id: match.id }
  if (newCertificate) return { action: 'create', others: live.length }
  throw new CliError(
    `the team already has ${live.length} distribution certificate(s), and none is stored on this machine. Apple never returns a private key, so Torq cannot use them. Import the one you hold with \`torq credentials import-ios\` (a .p12 and its profiles) or \`torq credentials import-eas\`. When you hold none, for example because Xcode signs in the cloud, run this again with --new-certificate to make another one beside them; Apple allows a team only a few. Torq never revokes a certificate`,
  )
}

/** Apple's answer to a certificate request when the team already has as many distribution certificates as it may. */
export const isCertificateLimit = (error: unknown): boolean => error instanceof AppleError && error.status === 409

/**
 * The Apple id of each target's bundle id, or a refusal that names every bundle id the team lacks and every capability
 * a bundle id lacks. Nothing is created or changed.
 */
export async function checkBundleIds(
  client: AppleClient,
  targets: { bundleId: string; keys: string[] }[],
): Promise<Map<string, string>> {
  const ids = new Map<string, string>()
  const problems: string[] = []
  for (const { bundleId, keys } of targets) {
    if (ids.has(bundleId)) continue
    const id = await client.findBundleId(bundleId)
    if (id === null) {
      problems.push(`the team has no bundle id ${bundleId}. Register it in the developer portal (Identifiers)`)
      continue
    }
    ids.set(bundleId, id)
    const have = new Set(await client.bundleIdCapabilities(id))
    for (const [capability, key] of requiredCapabilities(keys))
      if (!have.has(capability))
        problems.push(
          `${bundleId} needs the capability ${capability} (entitlement ${key}), which is not enabled for it`,
        )
  }
  if (problems.length > 0)
    throw new CliError(
      `${problems.join('; ')}. Torq never changes a bundle id or its capabilities: fix this in the developer portal, then run \`torq credentials ios-setup\` again. Nothing was created`,
    )
  return ids
}

export interface NewIdentity {
  certificateId: string
  p12: Buffer
  p12Path: string
  password: string
}

const pem = (base64: string): string =>
  `-----BEGIN CERTIFICATE-----\n${
    base64
      .replace(/\s+/g, '')
      .match(/.{1,64}/g)
      ?.join('\n') ?? ''
  }\n-----END CERTIFICATE-----\n`

/**
 * Makes a key and a request on this machine, has Apple issue the certificate, and pairs them in a `.p12`. The files go
 * in `dir`, a session folder (0700) that the caller removes. The `.p12` password is random and reaches openssl only
 * through the environment.
 */
export async function createIdentity(
  client: AppleClient,
  input: {
    dir: string
    env: Record<string, string | undefined>
    run: Runner
    register: (value: string) => void
  },
): Promise<NewIdentity> {
  const password = randomBytes(18).toString('base64url')
  input.register(password)
  const env = childEnvironment(input.env, { [P12_PASSWORD_VARIABLE]: password })
  const must = async (argv: string[], what: string): Promise<string> => {
    const result = await input.run(argv, env)
    if (result.code !== 0) throw new CliError(`openssl could not ${what}. Check that openssl is installed and on PATH`)
    return result.stdout
  }
  const key = join(input.dir, 'distribution.key.pem')
  await must(['openssl', 'genrsa', '-out', key, '2048'], 'make a key')
  // LibreSSL writes the key readable by others; the folder is private, but the file is too.
  await chmod(key, 0o600)
  const csr = await must(
    ['openssl', 'req', '-new', '-key', key, '-subj', '/CN=Torq Distribution/O=Torq'],
    'make a request',
  )
  const issued = await client.createCertificate(csr)
  const certPem = join(input.dir, 'distribution.cert.pem')
  await writeFile(certPem, pem(issued.content as string))
  const p12Path = join(input.dir, 'distribution.p12')
  const base = ['openssl', 'pkcs12', '-export', '-inkey', key, '-in', certPem, '-out', p12Path]
  const pass = ['-passout', `env:${P12_PASSWORD_VARIABLE}`]
  // OpenSSL 3 writes AES and PBKDF2 unless `-legacy`, and macOS `security import` cannot read that. LibreSSL, which
  // macOS ships, has no `-legacy` and already writes the older form, so the second try is the plain command.
  let made = await input.run([...base, '-legacy', ...pass], env)
  if (made.code !== 0) made = await input.run([...base, ...pass], env)
  if (made.code !== 0)
    throw new CliError(
      `Apple issued certificate ${issued.id}, but openssl could not pair it with its key in a .p12. Torq cannot use that certificate: revoke it in the developer portal and run this again`,
    )
  return { certificateId: issued.id, p12: await readFile(p12Path), p12Path, password }
}

/** A refusal because the name is taken: a 409, or a 4xx that talks about the name. */
const nameTaken = (error: AppleError): boolean =>
  error.status === 409 ||
  (error.status >= 400 && error.status < 500 && /already exists|duplicate|name/i.test(error.message))

/**
 * One App Store profile per bundle id, named `Torq <bundle id>`. The new profile is made first; then only the older
 * profiles with exactly that name are deleted. Returns the profile files by bundle id.
 */
export async function replaceProfiles(
  client: AppleClient,
  certificateId: string,
  bundleIds: Map<string, string>,
): Promise<{ bundleId: string; bytes: Buffer }[]> {
  const made: { bundleId: string; bytes: Buffer }[] = []
  for (const [bundleId, id] of bundleIds) {
    const name = profileName(bundleId)
    const older = await client.profilesNamed(name)
    let created: { id: string; bytes: Buffer }
    try {
      created = await client.createProfile(name, id, certificateId)
    } catch (error) {
      // Apple may refuse a second profile with the same name. Then, and only then, the older ones go first.
      if (!(error instanceof AppleError && nameTaken(error)) || older.length === 0) throw error
      for (const old of older) await client.deleteProfile(old)
      older.length = 0
      created = await client.createProfile(name, id, certificateId)
    }
    for (const old of older) if (old !== created.id) await client.deleteProfile(old)
    made.push({ bundleId, bytes: created.bytes })
  }
  return made
}
