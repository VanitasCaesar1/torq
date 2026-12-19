// Reads signing credentials with the tools that made them: `openssl` for a .p12, `keytool` for a keystore, and Node's
// X509Certificate for certificates. Adapted from ShipDeck's `src/core/credentials/android.ts` (see PROVENANCE.md). Every
// process goes through a `Runner`, so a test can fake it. A password reaches a child only through one environment
// variable, never an argument, and nothing here puts a password in an error.
import { X509Certificate } from 'node:crypto'
import { CliError } from '../errors'
import { parsePlist, type PlistDict } from '../artifact/plist'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}
/** Runs `argv` with exactly `env` as its environment. `input`, when given, is the child's standard input. */
export type Runner = (argv: string[], env: Record<string, string>, input?: string) => Promise<RunResult>

const TIMEOUT_MS = 60_000
/** `xcodebuild -showBuildSettings` on a cold workspace resolves packages first, which can take minutes. */
const XCODEBUILD_TIMEOUT_MS = 10 * 60_000

export const spawnRunner: Runner = async (argv, env, input) => {
  const tool = argv[0] as string
  try {
    const child = Bun.spawn(argv, {
      env,
      stdin: input === undefined ? 'ignore' : Buffer.from(input),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: tool === 'xcodebuild' ? XCODEBUILD_TIMEOUT_MS : TIMEOUT_MS,
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, stdout, stderr }
  } catch {
    throw new CliError(`${tool} was not found or could not start. Install it and put it on PATH`)
  }
}

export const P12_PASSWORD_VARIABLE = 'TORQ_P12_PASSWORD'
export const KEYSTORE_PASSWORD_VARIABLE = 'TORQ_KEYSTORE_PASSWORD'
const KEY_PASSWORD_VARIABLE = 'TORQ_KEY_PASSWORD'

/** The environment of a child: `PATH`, `JAVA_HOME` when set, and the password variables it needs. Not `process.env`. */
export function childEnvironment(
  env: Record<string, string | undefined>,
  extra: Record<string, string>,
): Record<string, string> {
  // This is the explicit add-back of the one secret the child needs (docs/designs/ship.md, D10).
  const result: Record<string, string> = { ...extra }
  for (const name of ['PATH', 'JAVA_HOME']) {
    const value = env[name]
    if (value !== undefined) result[name] = value
  }
  return result
}

export interface CertificateFacts {
  subject: string
  /** The common name, such as `Apple Distribution: Example Ltd (ABCDE12345)`. */
  commonName: string
  /** The organizational unit: Apple's team id. */
  team: string | null
  serial: string
  /** ISO date. */
  expires: string
  sha1: string
  sha256: string
}

const strip = (fingerprint: string): string => fingerprint.replaceAll(':', '').toLowerCase()

export function certificateFacts(cert: X509Certificate): CertificateFacts {
  const fields = new Map<string, string>()
  for (const line of cert.subject.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0 && !fields.has(line.slice(0, at))) fields.set(line.slice(0, at), line.slice(at + 1))
  }
  return {
    subject: cert.subject.replaceAll('\n', ', '),
    commonName: fields.get('CN') ?? '',
    team: fields.get('OU') ?? null,
    serial: cert.serialNumber,
    expires: new Date(cert.validTo).toISOString(),
    sha1: strip(cert.fingerprint),
    sha256: strip(cert.fingerprint256),
  }
}

export interface P12 {
  certificate: X509Certificate
  facts: CertificateFacts
}

/**
 * The certificate in a .p12, which also proves the password opens it. OpenSSL 3 refuses the RC2 and 3DES that Keychain
 * Access and older tools write unless it gets `-legacy`, so that is tried second; LibreSSL on macOS has no such flag.
 */
export async function readP12(
  file: string,
  password: string,
  env: Record<string, string | undefined>,
  run: Runner = spawnRunner,
): Promise<P12> {
  const childEnv = childEnvironment(env, { [P12_PASSWORD_VARIABLE]: password })
  const args = [
    'openssl',
    'pkcs12',
    '-info',
    '-nokeys',
    '-clcerts',
    '-in',
    file,
    '-passin',
    `env:${P12_PASSWORD_VARIABLE}`,
  ]
  let result = await run(args, childEnv)
  if (result.code !== 0 && /unsupported|legacy|RC2/i.test(result.stderr))
    result = await run([...args, '-legacy'], childEnv)
  if (result.code !== 0) {
    if (/invalid password|mac verify|maybe wrong password/i.test(result.stderr))
      throw new CliError('the password does not open the .p12 file')
    throw new CliError('openssl could not read the .p12 file. Check that it is a PKCS#12 file')
  }
  const pem = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(result.stdout)?.[0]
  if (pem === undefined) throw new CliError('the .p12 file holds no certificate')
  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(pem)
  } catch {
    throw new CliError('the certificate in the .p12 file cannot be read')
  }
  return { certificate, facts: certificateFacts(certificate) }
}

export interface ProfileFacts {
  name: string
  uuid: string
  team: string | null
  /** The app id without the team prefix. May end in `*`. */
  bundleId: string
  /** ISO date. */
  expires: string
  type: 'app-store' | 'ad-hoc' | 'development'
  certificates: X509Certificate[]
}

/** The facts in a .mobileprovision: a CMS envelope around an XML property list, which is found by its markers. */
export function readProfile(bytes: Buffer): ProfileFacts {
  const text = bytes.toString('latin1')
  const start = text.indexOf('<?xml')
  const end = text.lastIndexOf('</plist>')
  if (start < 0 || end < start) throw new CliError('the provisioning profile holds no property list')
  const plist = parsePlist(bytes.subarray(start, end + '</plist>'.length))
  const string = (value: unknown): string | null => (typeof value === 'string' ? value : null)
  const entitlements = typeof plist.Entitlements === 'object' && plist.Entitlements !== null ? plist.Entitlements : {}
  const entitlement = (name: string) => (entitlements as PlistDict)[name]
  const appId = string(entitlement('application-identifier'))
  const teams = Array.isArray(plist.TeamIdentifier) ? plist.TeamIdentifier : []
  const expires = plist.ExpirationDate
  if (appId === null || !(expires instanceof Date) || string(plist.UUID) === null)
    throw new CliError('the provisioning profile is missing its app id, UUID or expiry date')
  const certificates: X509Certificate[] = []
  for (const der of Array.isArray(plist.DeveloperCertificates) ? plist.DeveloperCertificates : []) {
    if (!(der instanceof Uint8Array)) continue
    try {
      certificates.push(new X509Certificate(der))
    } catch {}
  }
  return {
    name: string(plist.Name) ?? '',
    uuid: string(plist.UUID) as string,
    team: string(teams[0]),
    bundleId: appId.slice(appId.indexOf('.') + 1),
    expires: expires.toISOString(),
    type:
      plist.ProvisionedDevices === undefined && entitlement('get-task-allow') !== true
        ? 'app-store'
        : entitlement('get-task-allow') === true
          ? 'development'
          : 'ad-hoc',
    certificates,
  }
}

export interface KeystoreFacts {
  alias: string
  sha256: string
  /** ISO date. */
  expires: string
}

/**
 * Opens a keystore with `keytool -list -v` (the store password), reads the expiry from `-exportcert`, and proves the key password with `keytool
 * -certreq`, which has to unlock the private key and writes only a request to standard output. A PKCS12 keystore has
 * one password: keytool ignores a different key password there, so the check cannot tell.
 */
export async function readKeystore(
  file: string,
  alias: string,
  storePassword: string,
  keyPassword: string,
  env: Record<string, string | undefined>,
  run: Runner = spawnRunner,
): Promise<KeystoreFacts> {
  const childEnv = childEnvironment(env, {
    [KEYSTORE_PASSWORD_VARIABLE]: storePassword,
    [KEY_PASSWORD_VARIABLE]: keyPassword,
  })
  const listed = await run(
    ['keytool', '-list', '-v', '-keystore', file, `-storepass:env`, KEYSTORE_PASSWORD_VARIABLE, '-alias', alias],
    childEnv,
  )
  if (listed.code !== 0) {
    if (/does not exist/i.test(listed.stdout + listed.stderr))
      throw new CliError(`the keystore has no alias "${alias}"`)
    throw new CliError('keytool could not open the keystore: the store password is wrong, or it is not a keystore')
  }
  const sha256 = /SHA-?256:\s*([0-9A-F:]{95})/i.exec(listed.stdout)?.[1]
  if (sha256 === undefined) throw new CliError('keytool printed the keystore in a form Torq cannot read')
  if (!/Entry type:\s*(PrivateKeyEntry|keyEntry)/i.test(listed.stdout))
    throw new CliError(`the alias "${alias}" is not a private key entry`)
  // The date in `-list -v` ends in a zone abbreviation such as IST that no parser reads reliably, so the expiry comes
  // from the certificate itself.
  const exported = await run(
    [
      'keytool',
      '-exportcert',
      '-rfc',
      '-keystore',
      file,
      '-storepass:env',
      KEYSTORE_PASSWORD_VARIABLE,
      '-alias',
      alias,
    ],
    childEnv,
  )
  let expires: Date
  try {
    expires = new Date(new X509Certificate(exported.stdout).validTo)
  } catch {
    throw new CliError("keytool printed the key's certificate in a form Torq cannot read")
  }
  const unlocked = await run(
    [
      'keytool',
      '-certreq',
      '-keystore',
      file,
      '-storepass:env',
      KEYSTORE_PASSWORD_VARIABLE,
      '-alias',
      alias,
      '-keypass:env',
      KEY_PASSWORD_VARIABLE,
    ],
    childEnv,
  )
  if (unlocked.code !== 0) throw new CliError(`the key password does not open the key "${alias}"`)
  return { alias, sha256: strip(sha256), expires: expires.toISOString() }
}
