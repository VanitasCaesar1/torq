// The iOS half of `torq build` (docs/designs/ship.md, D9, D10, D11): the project and its targets, the profile for every
// target, the signing settings and build number written into the project, the archive and export inside a temporary
// keychain, and the checks on the `.ipa`. Every process goes through a runner, so a test can fake `xcodebuild` and
// `security`. No password reaches a child's arguments or environment: `security` gets them on standard input.
import { existsSync, readdirSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { Framework } from 'torq-protocol'
import { parsePlist } from '../artifact/plist'
import { readArtifact, readIpaBundles, type ArtifactInfo } from '../artifact/read'
import { CliError } from '../errors'
import { readProfile, type ProfileFacts } from './certs'
import { childEnv } from './env'
import { createKeychain, installProfiles } from './keychain'
import { setReleaseSettings } from './pbxproj'
import { materialise, readStore, type Store } from './store'
import { recordFile, releaseChanges, type Session } from './session'
import type { Runner } from './certs'
import type { StreamRunner } from './stream'

type Env = Record<string, string | undefined>

const P12_FILE = 'distribution.p12'
const DISTRIBUTION_FILE = 'distribution.json'
const PROFILES = 'profiles/'
const PROFILE_SUFFIX = '.mobileprovision'
/** The Xcode product types that carry a bundle id and are signed: apps, extensions, Watch apps and App Clips. */
const SIGNED_PRODUCT =
  /^com\.apple\.product-type\.(application|app-extension|extensionkit-extension|watchkit2-extension)/

/** Where Xcode builds: a workspace (React Native, Expo) or a project (NitroUI), and the scheme. Absolute paths. */
export interface IosProject {
  flag: '-workspace' | '-project'
  path: string
  scheme: string
}

/** The project and scheme to build. `--scheme` overrides the scheme. */
export function findProject(root: string, framework: Framework, scheme: string | undefined): IosProject {
  const ios = join(root, 'ios')
  if (framework === 'nitro-ui') {
    const path = join(ios, 'NitroUI.xcodeproj')
    if (!existsSync(path)) throw new CliError('ios/NitroUI.xcodeproj was not found. Run the build in a NitroUI app')
    return { flag: '-project', path, scheme: scheme ?? 'NitroUI' }
  }
  const spaces = existsSync(ios) ? readdirSync(ios).filter((name) => name.endsWith('.xcworkspace')) : []
  if (spaces.length !== 1)
    throw new CliError(
      spaces.length === 0
        ? 'ios/ has no .xcworkspace. Run the build in a React Native or Expo app with an ios/ folder, after `pod install`'
        : `ios/ has ${spaces.length} .xcworkspace folders (${spaces.join(', ')}), and Torq builds the one workspace of the template`,
    )
  const name = spaces[0] as string
  return { flag: '-workspace', path: join(ios, name), scheme: scheme ?? name.slice(0, -'.xcworkspace'.length) }
}

/** A target that is signed, from `xcodebuild -showBuildSettings -json`. */
export interface IosTarget {
  name: string
  bundleId: string
  /** The `.xcodeproj` that holds it. */
  xcodeproj: string
  /** Its Info.plist, when the target has a file. */
  infoPlist: string | null
  /** Its entitlements file (`CODE_SIGN_ENTITLEMENTS`), when the target has one. */
  entitlements: string | null
  /** Whether it is the app (not an extension or Watch app). */
  app: boolean
  /**
   * The version the app ships: its Info.plist's literal `CFBundleShortVersionString` when it has one (Expo's prebuild
   * writes the config's `version` there and leaves `MARKETING_VERSION` at the template's 1.0), else `MARKETING_VERSION`.
   */
  marketingVersion: string | null
  /** `INFOPLIST_KEY_ITSAppUsesNonExemptEncryption`. */
  encryption: string | null
}

/** The signed targets the scheme builds, from the Release build settings. Pods and other projects' libraries are left out. */
export async function readTargets(project: IosProject, env: Env, tool: Runner): Promise<IosTarget[]> {
  const result = await tool(
    [
      'xcodebuild',
      '-showBuildSettings',
      '-json',
      project.flag,
      project.path,
      '-scheme',
      project.scheme,
      '-configuration',
      'Release',
    ],
    childEnv(env),
  )
  const start = result.stdout.indexOf('[')
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout.slice(start < 0 ? 0 : start))
  } catch {
    parsed = null
  }
  if (result.code !== 0 || !Array.isArray(parsed))
    throw new CliError(
      `xcodebuild could not read the build settings of scheme ${project.scheme}. Check the scheme name (--scheme) and that the project opens in Xcode`,
    )
  const targets: IosTarget[] = []
  for (const item of parsed as { target?: unknown; buildSettings?: Record<string, unknown> }[]) {
    const settings = item.buildSettings ?? {}
    const text = (name: string): string | null => {
      const found = settings[name]
      return typeof found === 'string' && found !== '' ? found : null
    }
    const xcodeproj = text('PROJECT_FILE_PATH')
    const bundleId = text('PRODUCT_BUNDLE_IDENTIFIER')
    const type = text('PRODUCT_TYPE')
    const name = typeof item.target === 'string' ? item.target : text('TARGET_NAME')
    if (type === null || !SIGNED_PRODUCT.test(type) || xcodeproj === null || bundleId === null || name === null)
      continue
    if (/(^|\/)Pods\//.test(xcodeproj)) continue
    if (targets.some((known) => known.name === name && known.xcodeproj === xcodeproj)) continue
    const plist = text('INFOPLIST_FILE')
    const entitlements = text('CODE_SIGN_ENTITLEMENTS')
    const infoPlist =
      plist === null ? null : isAbsolute(plist) ? plist : join(text('SRCROOT') ?? dirname(xcodeproj), plist)
    targets.push({
      name,
      bundleId,
      xcodeproj,
      infoPlist,
      entitlements:
        entitlements === null
          ? null
          : isAbsolute(entitlements)
            ? entitlements
            : join(text('SRCROOT') ?? dirname(xcodeproj), entitlements),
      app: type === 'com.apple.product-type.application',
      marketingVersion: (await literalShortVersion(infoPlist)) ?? text('MARKETING_VERSION'),
      encryption: text('INFOPLIST_KEY_ITSAppUsesNonExemptEncryption'),
    })
  }
  if (targets.length === 0)
    throw new CliError(`scheme ${project.scheme} builds no app target. Name another scheme with --scheme`)
  return targets
}

/** An Info.plist's `CFBundleShortVersionString` when it is a literal, not `$(MARKETING_VERSION)`; null otherwise. */
async function literalShortVersion(path: string | null): Promise<string | null> {
  if (path === null || !existsSync(path)) return null
  let version: unknown
  try {
    version = parsePlist(new Uint8Array(await readFile(path))).CFBundleShortVersionString
  } catch {
    return null
  }
  return typeof version === 'string' && version !== '' && !version.includes('$(') ? version : null
}

/** The app: the shortest bundle id among the application targets, because an extension's id extends it. */
export function mainTarget(targets: IosTarget[]): IosTarget {
  const apps = targets.filter((target) => target.app)
  return [...(apps.length > 0 ? apps : targets)].sort((a, b) => a.bundleId.length - b.bundleId.length)[0] as IosTarget
}

/** Whether the main app answers the export compliance question: in its `Info.plist`, or as Xcode's generated key. */
export async function answersEncryption(main: IosTarget): Promise<boolean> {
  if (main.encryption === 'YES' || main.encryption === 'NO') return true
  if (main.infoPlist === null || !existsSync(main.infoPlist)) return false
  try {
    return (
      typeof parsePlist(new Uint8Array(await readFile(main.infoPlist)))['ITSAppUsesNonExemptEncryption'] === 'boolean'
    )
  } catch {
    return false
  }
}

/** The stored distribution certificate and profiles. */
export interface IosCredentials {
  store: Store
  p12Password: string
  team: string | null
  /** The certificate's SHA-1, lower-case hex: how Xcode is told which identity to sign with. */
  sha1: string
  expires: string
  /** By bundle id. */
  profiles: Map<string, { bytes: Buffer; facts: ProfileFacts }>
}

/** Reads the `.p12`'s facts and the profiles from the store, registering every secret. */
export async function readIosCredentials(
  root: string,
  env: Env,
  register: (value: string) => void,
): Promise<IosCredentials> {
  const store = await readStore(root, 'ios', env, register)
  const info = store.files.get(DISTRIBUTION_FILE)
  if (!store.files.has(P12_FILE) || info === undefined)
    throw new CliError('no distribution certificate is stored. Run `torq credentials import-ios` first')
  let facts: Record<string, unknown>
  try {
    facts = JSON.parse(info.toString('utf8')) as Record<string, unknown>
  } catch {
    throw new CliError(`the stored ${DISTRIBUTION_FILE} is not valid JSON. Import the certificate again`)
  }
  const text = (name: string): string => {
    const value = facts[name]
    if (typeof value !== 'string' || value === '')
      throw new CliError(`the stored ${DISTRIBUTION_FILE} has no ${name}. Import the certificate again`)
    return value
  }
  const p12Password = text('password')
  register(p12Password)
  const profiles = new Map<string, { bytes: Buffer; facts: ProfileFacts }>()
  for (const [path, bytes] of store.files) {
    if (!path.startsWith(PROFILES) || !path.endsWith(PROFILE_SUFFIX)) continue
    const profile = readProfile(bytes)
    profiles.set(profile.bundleId, { bytes, facts: profile })
  }
  return {
    store,
    p12Password,
    team: typeof facts.team === 'string' ? facts.team : null,
    sha1: text('sha1').toLowerCase(),
    expires: text('expires'),
    profiles,
  }
}

/** A target with the profile it signs with. */
export interface SigningEntry {
  target: IosTarget
  profile: { bytes: Buffer; facts: ProfileFacts }
}

/**
 * The profile for every target, or a refusal that names each target without one. It also refuses a profile that has
 * expired, is not an App Store profile, belongs to another team, or does not trust the stored certificate. Nothing here
 * takes a build number.
 */
export function planSigning(targets: IosTarget[], credentials: IosCredentials): SigningEntry[] {
  const missing = targets.filter((target) => !credentials.profiles.has(target.bundleId))
  if (missing.length > 0)
    throw new CliError(
      `no provisioning profile is stored for ${missing.map((target) => `${target.bundleId} (target ${target.name})`).join(', ')}. Make an App Store profile for each bundle id and import it with \`torq credentials import-ios\` (every profile in one command)`,
    )
  if (Date.parse(credentials.expires) <= Date.now())
    throw new CliError(`the stored distribution certificate expired on ${credentials.expires.slice(0, 10)}`)
  return targets.map((target) => {
    const profile = credentials.profiles.get(target.bundleId) as SigningEntry['profile']
    const { facts } = profile
    const label = `the stored profile for ${target.bundleId}`
    if (Date.parse(facts.expires) <= Date.now()) throw new CliError(`${label} expired on ${facts.expires.slice(0, 10)}`)
    if (facts.type !== 'app-store')
      throw new CliError(`${label} is a ${facts.type} profile, and a store build needs an App Store profile`)
    if (facts.team !== credentials.team)
      throw new CliError(
        `${label} belongs to team ${facts.team ?? 'unknown'}, the certificate to ${credentials.team ?? 'unknown'}`,
      )
    if (!facts.certificates.some((cert) => cert.fingerprint.replaceAll(':', '').toLowerCase() === credentials.sha1))
      throw new CliError(
        `${label} does not trust the stored certificate. Make a profile that includes it and import it again`,
      )
    return { target, profile }
  })
}

const xmlEscape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** The `exportOptions.plist` for the export: App Store method, manual signing, one profile per bundle id. */
export function exportOptions(input: { team: string; identity: string; profiles: [string, string][] }): string {
  const entry = (key: string, text: string): string =>
    `\t<key>${xmlEscape(key)}</key>\n\t<string>${xmlEscape(text)}</string>\n`
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    entry('method', 'app-store-connect') +
      // Otherwise Xcode's export renumbers the build to the next number App Store Connect has free, and the .ipa would
      // not carry the number Torq took and registers.
      '\t<key>manageAppVersionAndBuildNumber</key>\n\t<false/>\n' +
      entry('signingStyle', 'manual') +
      entry('signingCertificate', input.identity) +
      entry('teamID', input.team) +
      '\t<key>provisioningProfiles</key>\n\t<dict>\n' +
      input.profiles
        .map(([bundleId, name]) => `\t\t<key>${xmlEscape(bundleId)}</key>\n\t\t<string>${xmlEscape(name)}</string>\n`)
        .join('') +
      '\t</dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/** Writes a tracked file, recording its content first so the session can put it back. */
async function change(session: Session, path: string, text: string): Promise<void> {
  await recordFile(session, path, await readFile(path))
  await writeFile(path, text)
}

/**
 * The signing settings and the build number, in each target's Release configuration (D9), and the build number in each
 * target's `Info.plist` when it holds a literal `CFBundleVersion`. Original contents go in the session first.
 */
export async function writeSigning(
  session: Session,
  entries: SigningEntry[],
  input: { team: string; identity: string; buildNumber: number },
): Promise<void> {
  const projects = new Map<string, SigningEntry[]>()
  for (const entry of entries)
    projects.set(entry.target.xcodeproj, [...(projects.get(entry.target.xcodeproj) ?? []), entry])
  for (const [xcodeproj, group] of projects) {
    const file = join(xcodeproj, 'project.pbxproj')
    let text = await readFile(file, 'utf8')
    for (const { target, profile } of group)
      text = setReleaseSettings(
        text,
        target.name,
        {
          DEVELOPMENT_TEAM: input.team,
          CODE_SIGN_STYLE: 'Manual',
          CODE_SIGN_IDENTITY: input.identity,
          PROVISIONING_PROFILE_SPECIFIER: profile.facts.name,
          CURRENT_PROJECT_VERSION: String(input.buildNumber),
        },
        ['PROVISIONING_PROFILE'],
      )
    await change(session, file, text)
  }
  for (const { target } of entries) {
    if (target.infoPlist === null || !existsSync(target.infoPlist)) continue
    const plist = await readFile(target.infoPlist, 'utf8')
    const literal = /(<key>CFBundleVersion<\/key>\s*<string>)([^<$]*)(<\/string>)/.exec(plist)
    if (literal !== null)
      await change(
        session,
        target.infoPlist,
        plist.replace(literal[0], `${literal[1]}${input.buildNumber}${literal[3]}`),
      )
  }
}

/** `--keychain <path>` for codesign, which splits the value like a shell does. */
const keychainFlags = (path: string): string => `--keychain ${/\s/.test(path) ? JSON.stringify(path) : path}`

/**
 * Archives and exports inside a temporary keychain and returns the one `.ipa` Xcode made. Whatever happens, tracked files
 * are put back, the profiles Torq installed are removed, and the keychain leaves the search list.
 */
export async function runXcode(input: {
  session: Session
  project: IosProject
  entries: SigningEntry[]
  credentials: IosCredentials
  buildNumber: number
  env: Env
  run: StreamRunner
  security: Runner
  register: (value: string) => void
  log: (line: string) => void
}): Promise<string> {
  const { session, credentials, project } = input
  const team = credentials.team
  if (team === null) throw new CliError(`the stored ${DISTRIBUTION_FILE} has no team. Import the certificate again`)
  const identity = credentials.sha1.toUpperCase()
  try {
    const stored = await materialise(credentials.store, session)
    const keychain = await createKeychain({
      session,
      p12: join(stored, P12_FILE),
      p12Password: credentials.p12Password,
      security: input.security,
      env: input.env,
      register: input.register,
    })
    await installProfiles({
      session,
      env: input.env,
      profiles: input.entries.map(({ profile }) => ({ uuid: profile.facts.uuid, bytes: profile.bytes })),
    })
    await writeSigning(session, input.entries, { team, identity, buildNumber: input.buildNumber })

    const archive = join(session.dir, 'build.xcarchive')
    const exported = join(session.dir, 'export')
    const options = join(session.dir, 'exportOptions.plist')
    await writeFile(
      options,
      exportOptions({
        team,
        identity,
        profiles: input.entries.map(({ target, profile }) => [target.bundleId, profile.facts.name]),
      }),
    )
    const env = childEnv(input.env)
    const cwd = dirname(input.project.path)
    input.log('Archiving')
    let code = await input.run(
      [
        'xcodebuild',
        'archive',
        project.flag,
        project.path,
        '-scheme',
        project.scheme,
        '-configuration',
        'Release',
        '-destination',
        'generic/platform=iOS',
        '-archivePath',
        archive,
        `CURRENT_PROJECT_VERSION=${input.buildNumber}`,
        `OTHER_CODE_SIGN_FLAGS=${keychainFlags(keychain.path)}`,
      ],
      { cwd, env, onLine: input.log },
    )
    if (code !== 0) throw new CliError(`xcodebuild archive failed (exit ${code}). Its output is above`)
    input.log('Exporting')
    code = await input.run(
      [
        'xcodebuild',
        '-exportArchive',
        '-archivePath',
        archive,
        '-exportPath',
        exported,
        '-exportOptionsPlist',
        options,
      ],
      { cwd, env, onLine: input.log },
    )
    if (code !== 0) throw new CliError(`xcodebuild -exportArchive failed (exit ${code}). Its output is above`)
    const made = (await readdir(exported).catch(() => [] as string[])).filter((name) => name.endsWith('.ipa'))
    if (made.length !== 1)
      throw new CliError(
        `Xcode finished but ${made.length === 0 ? 'made no' : 'made more than one'} .ipa in the export folder`,
      )
    return join(exported, made[0] as string)
  } finally {
    await releaseChanges(session, { security: input.security, env: input.env }).catch((error: unknown) => {
      input.log(
        `warning: could not undo every change of this build (${error instanceof Error ? error.message : String(error)}). The next \`torq build\` or \`torq credentials\` tries again`,
      )
    })
  }
}

/**
 * Reads the `.ipa` and every bundle in it: each must carry exactly `buildNumber` as `CFBundleVersion`. Returns the main
 * app's facts. A bundle with another number would be refused by App Store Connect, or worse, accepted with a wrong one.
 */
export async function checkIpa(ipa: string, buildNumber: number, framework: Framework): Promise<ArtifactInfo> {
  const info = await readArtifact(ipa, undefined, framework)
  for (const bundle of await readIpaBundles(ipa)) {
    if (bundle.build !== String(buildNumber))
      throw new CliError(
        `${basename(bundle.path)} has CFBundleVersion ${bundle.build === null ? 'none' : bundle.build}, not ${buildNumber}: Xcode did not use the injected build number for it. Check that its target does not set its own CURRENT_PROJECT_VERSION in an .xcconfig or a script that overrides it`,
      )
  }
  return info
}
