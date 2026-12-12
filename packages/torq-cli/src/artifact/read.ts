// Reads a store build (.ipa, .app, .apk or .aab) and returns what Torq needs to register it: the platform, the binary
// version as a device computes it, the Torq config block, and the embedded Hermes bundle. It reads the file and nothing
// else: no network, no build. Every refusal is a `CliError` with one line that says what to do.

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { hermesVersion, sha256Hex } from 'torq-protocol'
import { CliError } from '../errors'
import { parseBinaryManifest, parseProtoManifest, type AndroidManifest, type TypedValue } from './android-manifest'
import { parsePlist, type PlistDict } from './plist'
import { DEFAULT_ZIP_LIMITS, fileSource, openZip, type ZipArchive, type ZipLimits } from './zip'

export type ArtifactKind = 'ipa' | 'app' | 'apk' | 'aab'

export interface ArtifactInfo {
  platform: 'ios' | 'android'
  kind: ArtifactKind
  /** `CFBundleIdentifier` or the Android package. Printed only. */
  bundleId: string
  /** What the device reports, for example `2.4.0/45`. */
  binaryVersion: string
  config: { appId: string; channel: string; signedAnswers: boolean }
  /** The `versionCodeMajor` of an Android build, 0 for the rest. Devices below API 28 ignore a nonzero one. */
  versionCodeMajor: number
  /** The embedded bundle: Hermes bytecode. */
  bundle: Uint8Array
  bundleSha256: string
  bytecodeVersion: number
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
  close(): Promise<void>
}

export async function readArtifact(path: string, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ArtifactInfo> {
  const kind = kindOf(path)
  const info = await stat(path).catch(() => null)
  if (!info) throw new CliError(`${path} does not exist`)
  if ((kind === 'app') !== info.isDirectory()) {
    throw new CliError(`${path} should be ${kind === 'app' ? 'a folder' : 'a file'}, as a ${kind} is`)
  }
  const files = kind === 'app' ? await appFolder(path) : await zipFiles(path, kind, limits)
  try {
    return await describe(path, files)
  } finally {
    await files.close()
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
    close: async () => undefined,
  }
}

async function zipFiles(path: string, kind: 'ipa' | 'apk' | 'aab', limits: ZipLimits): Promise<Files> {
  const zip = await openZip(await fileSource(path), limits)
  try {
    const paths = await locate(zip, kind, path)
    const get = async (name: string) => {
      const entry = zip.find(name)
      return entry ? zip.read(entry) : null
    }
    return {
      kind,
      info: await get(paths.info),
      bundle: await get(paths.bundle),
      bundlePath: paths.bundle,
      close: () => zip.close(),
    }
  } catch (error) {
    await zip.close()
    throw error
  }
}

async function locate(zip: ZipArchive, kind: 'ipa' | 'apk' | 'aab', path: string) {
  if (kind === 'apk') return { info: 'AndroidManifest.xml', bundle: 'assets/main.js' }
  if (kind === 'aab') return { info: 'base/manifest/AndroidManifest.xml', bundle: 'base/assets/main.js' }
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
  return { info: `Payload/${app}/Info.plist`, bundle: `Payload/${app}/main.hbc` }
}

async function describe(path: string, files: Files): Promise<ArtifactInfo> {
  if (!files.info)
    throw new CliError(
      `${path} has no ${files.kind === 'ipa' || files.kind === 'app' ? 'Info.plist' : 'AndroidManifest.xml'}, so it is not a build Torq can read`,
    )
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
  }
  if (files.kind === 'ipa' || files.kind === 'app') return { ...common, ...iosFacts(parsePlist(files.info)) }
  const manifest = files.kind === 'apk' ? parseBinaryManifest(files.info) : parseProtoManifest(files.info)
  return { ...common, ...androidFacts(manifest) }
}

type Facts = Omit<ArtifactInfo, 'kind' | 'bundle' | 'bundleSha256' | 'bytecodeVersion'>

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
    config: { appId, channel, signedAnswers: torq?.['SignedAnswers'] === true },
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
    config: { appId, channel, signedAnswers: texts.get('dev.torq.SIGNED_ANSWERS') === 'true' },
    versionCodeMajor: major,
  }
}
