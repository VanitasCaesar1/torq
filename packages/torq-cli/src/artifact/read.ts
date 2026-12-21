// Reads a store build (.ipa, .app, .apk or .aab) and returns what Torq needs to register it: the platform, the binary
// version as a device computes it, the Torq config block, and the embedded Hermes bundle. It reads the file and nothing
// else: no network, no build. Every refusal is a `CliError` with one line that says what to do.

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { hermesVersion, sha256Hex, type Framework } from 'torq-protocol'
import type { Source } from 'torq-rn-fingerprint'
import { CliError } from '../errors'
import { parseBinaryManifest, parseProtoManifest, type AndroidManifest, type TypedValue } from './android-manifest'
import { parsePlist as parsePlistBytes, type PlistDict } from './plist'
import { readRnIdentity, type RnEntries } from './rn'
import { DEFAULT_ZIP_LIMITS, fileSource, openZip, type ZipArchive, type ZipLimits } from './zip'

export type ArtifactKind = 'ipa' | 'app' | 'apk' | 'aab'

export interface ArtifactInfo {
  platform: 'ios' | 'android'
  kind: ArtifactKind
  /** `CFBundleIdentifier` or the Android package. Printed only. */
  bundleId: string
  /** What the device reports, for example `2.4.0/45`. */
  binaryVersion: string
  config: {
    appId: string
    channel: string
    signedAnswers: boolean
    /** `dev.torq.SIM` is there: a `torq sim build`, which no user may get. */
    sim: boolean
    server: string
    publicKeys: string[]
  }
  /** The `versionCodeMajor` of an Android build, 0 for the rest. Devices below API 28 ignore a nonzero one. */
  versionCodeMajor: number
  /** The embedded bundle: Hermes bytecode. */
  bundle: Uint8Array
  bundleSha256: string
  bytecodeVersion: number
  /** `react-native` when the build holds `torq-binary.json`, else `nitro-ui`. */
  framework: Framework
  /** React Native only: what the identity resource says. */
  frameworkId?: string
  engine?: string
  sources?: Source[]
}

export const SIM_BUILD_REFUSED = "This is a sim build. It trusts a throwaway key and can't be registered or uploaded."

/** `register`, `submit` and `build` call this right after `readArtifact`. */
export function refuseSimBuild(info: ArtifactInfo): void {
  if (info.config.sim) throw new CliError(SIM_BUILD_REFUSED)
}

const BINARY_VERSION_LIMIT = 64
const NO_BLOCK =
  'this build has no complete Torq config block, so it never asks for updates; add the block from the client setup ' +
  'in the docs, build the Release again and register that build'

/** The raw files of a build, whatever holds them. */
interface Files {
  kind: ArtifactKind
  info: Uint8Array | null
  bundle: Uint8Array | null
  /** Where the bundle was looked for, for the message when it is not there. */
  bundlePath: string
  /** The files as the React Native reader sees them. */
  rn: RnEntries
  close(): Promise<void>
}

/**
 * `expected` is the framework of the checkout that asks. A React Native checkout needs the identity resource, so a
 * build without it gets a message that says so rather than one about a NitroUI bundle.
 */
export async function readArtifact(
  path: string,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
  expected?: Framework,
): Promise<ArtifactInfo> {
  const kind = kindOf(path)
  const info = await stat(path).catch(() => null)
  if (!info) throw new CliError(`${path} does not exist`)
  if ((kind === 'app') !== info.isDirectory()) {
    throw new CliError(`${path} should be ${kind === 'app' ? 'a folder' : 'a file'}, as a ${kind} is`)
  }
  const files = kind === 'app' ? await appFolder(path) : await zipFiles(path, kind, limits)
  try {
    return await describe(path, files, expected)
  } finally {
    await files.close()
  }
}

/** `parsePlist` for an `Info.plist`: its refusals name the file and say what to do. */
function parsePlist(bytes: Uint8Array): PlistDict {
  try {
    return parsePlistBytes(bytes)
  } catch (error) {
    if (error instanceof CliError && error.message.startsWith('the property list '))
      throw new CliError(`Info.plist ${error.message.slice('the property list '.length)}; build the app again`)
    throw error
  }
}

/** The `Info.plist` of an `.ipa`, for the facts a store upload needs that `ArtifactInfo` does not keep. */
export async function readIpaInfoPlist(path: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<PlistDict> {
  const files = await zipFiles(path, 'ipa', limits)
  try {
    if (!files.info) throw new CliError(`${path} has no Info.plist, so it is not a build Torq can read`)
    return parsePlist(files.info)
  } finally {
    await files.close()
  }
}

export interface IpaBundle {
  /** The bundle's folder inside the `.ipa`, such as `Payload/Example.app/PlugIns/Share.appex`. */
  path: string
  bundleId: string
  /** `CFBundleVersion`, when it is text. */
  build: string | null
}

/** Every app and app extension bundle in an `.ipa` (the app, its `PlugIns`, a Watch app), each with its build number. */
export async function readIpaBundles(path: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<IpaBundle[]> {
  const zip = await openZip(await fileSource(path), limits)
  try {
    const found: IpaBundle[] = []
    for (const entry of zip.entries) {
      const match = /^(Payload\/(?:[^/]+\/)*?[^/]+\.(?:app|appex))\/Info\.plist$/.exec(entry.name)
      if (!match) continue
      const plist = parsePlist(await zip.read(entry))
      const text = (value: unknown) => (typeof value === 'string' ? value : null)
      found.push({
        path: match[1] as string,
        bundleId: text(plist['CFBundleIdentifier']) ?? '',
        build: text(plist['CFBundleVersion']),
      })
    }
    return found
  } finally {
    await zip.close()
  }
}

function kindOf(path: string): ArtifactKind {
  const extension = /\.(ipa|app|apk|aab)\/*$/i.exec(path)?.[1]?.toLowerCase()
  if (!extension) {
    throw new CliError(`${path} is not a store build: Torq reads an .ipa, an .app folder, an .apk or an .aab`)
  }
  return extension as ArtifactKind
}

async function appFolder(path: string): Promise<Files> {
  const optional = (name: string) =>
    readFile(join(path, name)).then(
      (b) => new Uint8Array(b),
      () => null,
    )
  return {
    kind: 'app',
    info: await optional('Info.plist'),
    bundle: await optional('main.hbc'),
    bundlePath: 'main.hbc',
    rn: {
      platform: 'ios',
      names: await walk(path, '', 5),
      read: (name) => optional(name),
    },
    close: async () => undefined,
  }
}

/** The files under `dir`, as paths relative to it, down to `depth` folders. */
async function walk(dir: string, prefix: string, depth: number): Promise<string[]> {
  const found: string[] = []
  const items = await readdir(join(dir, prefix), { withFileTypes: true }).catch(() => [])
  for (const item of items) {
    const name = prefix === '' ? item.name : `${prefix}/${item.name}`
    if (item.isDirectory()) {
      if (depth > 0) found.push(...(await walk(dir, name, depth - 1)))
    } else found.push(name)
  }
  return found
}

async function zipFiles(path: string, kind: 'ipa' | 'apk' | 'aab', limits: ZipLimits): Promise<Files> {
  const zip = await openZip(await fileSource(path), limits)
  try {
    const paths = await locate(zip, kind, path)
    const get = async (name: string) => {
      const entry = zip.find(name)
      return entry ? zip.read(entry) : null
    }
    const root = paths.root
    return {
      kind,
      info: await get(paths.info),
      bundle: await get(paths.bundle),
      bundlePath: paths.bundle,
      rn: {
        platform: kind === 'ipa' ? 'ios' : 'android',
        names: zip.entries
          .filter((e) => e.name.startsWith(root) && !e.name.endsWith('/'))
          .map((e) => e.name.slice(root.length)),
        read: (name) => get(`${root}${name}`),
      },
      close: () => zip.close(),
    }
  } catch (error) {
    await zip.close()
    throw error
  }
}

async function locate(zip: ZipArchive, kind: 'ipa' | 'apk' | 'aab', path: string) {
  if (kind === 'apk') return { root: '', info: 'AndroidManifest.xml', bundle: 'assets/main.js' }
  if (kind === 'aab') return { root: 'base/', info: 'base/manifest/AndroidManifest.xml', bundle: 'base/assets/main.js' }
  const apps = new Set<string>()
  for (const entry of zip.entries) {
    const match = /^Payload\/([^/]+\.app)\//.exec(entry.name)
    if (match) apps.add(match[1]!)
  }
  if (apps.size !== 1) {
    throw new CliError(
      `${path} holds ${apps.size === 0 ? 'no .app' : `${apps.size} .app folders`} under Payload/, and Torq reads an ipa with exactly one`,
    )
  }
  const [app] = apps
  return { root: `Payload/${app}/`, info: `Payload/${app}/Info.plist`, bundle: `Payload/${app}/main.hbc` }
}

async function describe(path: string, files: Files, expected: Framework | undefined): Promise<ArtifactInfo> {
  if (!files.info)
    throw new CliError(
      `${path} has no ${files.kind === 'ipa' || files.kind === 'app' ? 'Info.plist' : 'AndroidManifest.xml'}, so it is not a build Torq can read`,
    )
  const rn = await readRnIdentity(files.rn)
  if (rn !== null) {
    let facts: Facts
    if (files.kind === 'ipa' || files.kind === 'app') facts = iosFacts(parsePlist(files.info))
    else {
      const manifest = androidManifest(files)
      // react-native-torq turns itself off in a debuggable build, whatever its build type is called.
      if (manifest.debuggable) {
        throw new CliError(
          `${path} is a debuggable build, so Torq is off on its devices: register a non-debuggable Release build`,
        )
      }
      if (manifest.debuggable === null) {
        throw new CliError(
          `${path} sets android:debuggable to a value Torq cannot read (a resource reference), so it cannot tell whether Torq is off on its devices: set it to a plain true or false`,
        )
      }
      facts = androidFacts(manifest)
    }
    return {
      ...facts,
      kind: files.kind,
      bundle: rn.bundle,
      bundleSha256: await sha256Hex(rn.bundle),
      bytecodeVersion: rn.bytecodeVersion,
      framework: 'react-native',
      frameworkId: rn.frameworkId,
      engine: rn.engine,
      sources: rn.sources,
    }
  }
  if (expected === 'react-native') {
    throw new CliError(
      `${path} has no torq-binary.json, so Torq is off in this build: add react-native-torq to the app, build the Release again and register that build`,
    )
  }
  if (!files.bundle) {
    throw new CliError(
      `${path} has no embedded bundle (${files.bundlePath}); register a Release build made with NitroUI`,
    )
  }
  const bytecodeVersion = hermesVersion(files.bundle)
  if (bytecodeVersion === null) {
    throw new CliError(
      `${path} embeds ${files.bundlePath} as text, not Hermes bytecode: a Debug build; register the Release build`,
    )
  }
  const common = {
    kind: files.kind,
    bundle: files.bundle,
    bundleSha256: await sha256Hex(files.bundle),
    bytecodeVersion,
    framework: 'nitro-ui' as Framework,
  }
  if (files.kind === 'ipa' || files.kind === 'app') return { ...common, ...iosFacts(parsePlist(files.info)) }
  return { ...common, ...androidFacts(androidManifest(files)) }
}

function androidManifest(files: Files): AndroidManifest {
  const info = files.info as Uint8Array
  return files.kind === 'apk' ? parseBinaryManifest(info) : parseProtoManifest(info)
}

type Facts = Omit<
  ArtifactInfo,
  'kind' | 'bundle' | 'bundleSha256' | 'bytecodeVersion' | 'framework' | 'frameworkId' | 'engine' | 'sources'
>

function iosFacts(plist: PlistDict): Facts {
  // The device reads each value with `as? String`, so a number where text belongs is read as nothing.
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const block = plist['Torq']
  const torq =
    block &&
    typeof block === 'object' &&
    !Array.isArray(block) &&
    !(block instanceof Date) &&
    !(block instanceof Uint8Array)
      ? block
      : null
  const server = text(torq?.['Server'])
  const appId = text(torq?.['AppId'])
  const channel = text(torq?.['Channel'])
  if (server === undefined || appId === undefined || channel === undefined) throw new CliError(NO_BLOCK)
  const version = `${text(plist['CFBundleShortVersionString']) ?? ''}/${text(plist['CFBundleVersion']) ?? ''}`
  return {
    platform: 'ios',
    bundleId: text(plist['CFBundleIdentifier']) ?? '',
    // Swift's `prefix(64)` counts characters, which are grapheme clusters.
    binaryVersion: [...new Intl.Segmenter().segment(version)]
      .slice(0, BINARY_VERSION_LIMIT)
      .map((part) => part.segment)
      .join(''),
    config: {
      appId,
      channel,
      signedAnswers: torq?.['SignedAnswers'] === true,
      // `torq sim build` is Android only.
      sim: false,
      server,
      publicKeys: Array.isArray(torq?.['PublicKeys']) ? torq['PublicKeys'].filter((k) => typeof k === 'string') : [],
    },
    versionCodeMajor: 0,
  }
}

/** The text the device gets from `metaData.get(key)?.toString()`, or null when the reader cannot reproduce it. */
function deviceText(value: TypedValue): string | null {
  switch (value.type) {
    case 'string':
      return value.value
    case 'boolean':
      return value.value ? 'true' : 'false'
    case 'integer':
      return String(value.value)
    default:
      return null
  }
}

function androidFacts(manifest: AndroidManifest): Facts {
  const texts = new Map<string, string>()
  for (const [key, value] of Object.entries(manifest.metaData)) {
    if (!key.startsWith('dev.torq.')) continue
    const text = deviceText(value)
    if (text === null) {
      const what =
        value.type === 'reference'
          ? 'a resource reference'
          : `a ${value.type === 'other' ? value.kind : value.type} value`
      throw new CliError(
        `${key} in AndroidManifest.xml is ${what}, which a device reads as text Torq cannot reproduce; ` +
          'write it as a literal string, boolean or whole number in the manifest and build again',
      )
    }
    texts.set(key, text)
  }
  const server = texts.get('dev.torq.SERVER')
  const appId = texts.get('dev.torq.APP_ID')
  const channel = texts.get('dev.torq.CHANNEL')
  if (server === undefined || appId === undefined || channel === undefined) throw new CliError(NO_BLOCK)
  const major = manifest.versionCodeMajor ?? 0
  // `longVersionCode` is `versionCodeMajor << 32 | versionCode`, with the low word unsigned.
  const code = (BigInt(major >>> 0) << 32n) | BigInt((manifest.versionCode ?? 0) >>> 0)
  const version = `${manifest.versionName ?? ''}/${code}`
  return {
    platform: 'android',
    bundleId: manifest.package ?? '',
    // Kotlin's `take(64)` counts UTF-16 code units, as `slice` does.
    binaryVersion: version.slice(0, BINARY_VERSION_LIMIT),
    config: {
      appId,
      channel,
      signedAnswers: texts.get('dev.torq.SIGNED_ANSWERS') === 'true',
      sim: texts.has('dev.torq.SIM'),
      server,
      publicKeys: (texts.get('dev.torq.PUBLIC_KEYS') ?? '')
        .split(',')
        .map((key) => key.trim())
        .filter((key) => key !== ''),
    },
    versionCodeMajor: major,
  }
}
