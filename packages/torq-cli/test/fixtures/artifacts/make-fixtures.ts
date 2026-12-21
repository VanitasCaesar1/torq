// Builds the archives and `.app` folders the artifact tests read, at test time, from the small files beside it. No
// archive is committed. The zip writer is the smallest one that gives the reader something real to open.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

const here = import.meta.dir

export interface ZipFile {
  name: string
  data: Uint8Array | string
  /** Stored (0) or deflate (8). Deflate is the default. */
  method?: 0 | 8
  /** What the central directory claims about the size, when a test needs it to be a lie. */
  declaredSize?: number
}

const bytes = (data: Uint8Array | string): Uint8Array =>
  typeof data === 'string' ? new TextEncoder().encode(data) : data

export function zipOf(files: ZipFile[]): Uint8Array {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const file of files) {
    const raw = bytes(file.data)
    const method = file.method ?? 8
    const packed = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw
    const name = new TextEncoder().encode(file.name)
    const crc = Bun.hash.crc32(raw)
    const size = file.declaredSize ?? raw.length

    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x800, true)
    lv.setUint16(8, method, true)
    lv.setUint16(12, 0x21, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, packed.length, true)
    lv.setUint32(22, size, true)
    lv.setUint16(26, name.length, true)
    local.set(name, 30)

    const entry = new Uint8Array(46 + name.length)
    const ev = new DataView(entry.buffer)
    ev.setUint32(0, 0x02014b50, true)
    ev.setUint16(4, 20, true)
    ev.setUint16(6, 20, true)
    ev.setUint16(8, 0x800, true)
    ev.setUint16(10, method, true)
    ev.setUint16(14, 0x21, true)
    ev.setUint32(16, crc, true)
    ev.setUint32(20, packed.length, true)
    ev.setUint32(24, size, true)
    ev.setUint16(28, name.length, true)
    ev.setUint32(42, offset, true)
    entry.set(name, 46)

    parts.push(local, packed)
    central.push(entry)
    offset += local.length + packed.length
  }
  const directorySize = central.reduce((sum, entry) => sum + entry.length, 0)
  const end = new Uint8Array(22)
  const dv = new DataView(end.buffer)
  dv.setUint32(0, 0x06054b50, true)
  dv.setUint16(8, files.length, true)
  dv.setUint16(10, files.length, true)
  dv.setUint32(12, directorySize, true)
  dv.setUint32(16, offset, true)
  return concat([...parts, ...central, end])
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const fixture = async (name: string) => new Uint8Array(await readFile(join(here, name)))

/** Hermes bytecode as far as the reader looks: the 12-byte header (version 100), then filler. */
export async function hermesBundle(filler = 'bytecode'): Promise<Uint8Array> {
  return concat([await fixture('hermes-header.bin'), bytes(filler)])
}

/** A Debug build's bundle: JavaScript text. */
export const textBundle = (): Uint8Array => bytes('var NitroExample = (function () {})()\n')

export type PlistFixture = 'Info.xml.plist' | 'Info.binary.plist' | 'Info-no-server.plist'
export type ManifestFixture =
  | 'release'
  | 'version-code-major'
  | 'long-version-name'
  | 'typed-values'
  | 'app-id-reference'
  | 'no-server'
  | 'float-value'
  | 'debuggable'
  | 'debuggable-reference'
  | 'sim'

export interface IosOptions {
  plist?: PlistFixture | Uint8Array
  /** `null` leaves the bundle out. */
  bundle?: Uint8Array | null
  /** The `.app` folder's name inside the ipa. */
  app?: string
}

async function plistBytes(plist: PlistFixture | Uint8Array | undefined): Promise<Uint8Array> {
  return plist instanceof Uint8Array ? plist : fixture(plist ?? 'Info.xml.plist')
}

export async function writeApp(dir: string, options: IosOptions = {}): Promise<string> {
  const path = join(dir, `${options.app ?? 'Example.app'}`)
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'Info.plist'), await plistBytes(options.plist))
  const bundle = options.bundle === undefined ? await hermesBundle() : options.bundle
  if (bundle) await writeFile(join(path, 'main.hbc'), bundle)
  return path
}

export async function writeIpa(
  dir: string,
  options: IosOptions & { extra?: ZipFile[]; apps?: string[] } = {},
): Promise<string> {
  const files: ZipFile[] = []
  const bundle = options.bundle === undefined ? await hermesBundle() : options.bundle
  const info = await plistBytes(options.plist)
  for (const app of options.apps ?? [options.app ?? 'Example.app']) {
    files.push({ name: `Payload/${app}/`, data: '', method: 0 }, { name: `Payload/${app}/Info.plist`, data: info })
    if (bundle) files.push({ name: `Payload/${app}/main.hbc`, data: bundle })
  }
  const path = join(dir, 'Example.ipa')
  await writeFile(path, zipOf([...files, ...(options.extra ?? [])]))
  return path
}

export interface AndroidOptions {
  manifest?: ManifestFixture
  /** `null` leaves the bundle out. */
  bundle?: Uint8Array | null
}

export async function writeApk(dir: string, options: AndroidOptions = {}): Promise<string> {
  const bundle = options.bundle === undefined ? await hermesBundle() : options.bundle
  const files: ZipFile[] = [
    { name: 'AndroidManifest.xml', data: await fixture(`manifests/${options.manifest ?? 'release'}.axml`) },
  ]
  if (bundle) files.push({ name: 'assets/main.js', data: bundle })
  const path = join(dir, 'example.apk')
  await writeFile(path, zipOf(files))
  return path
}

export async function writeAab(dir: string, options: AndroidOptions = {}): Promise<string> {
  const bundle = options.bundle === undefined ? await hermesBundle() : options.bundle
  const files: ZipFile[] = [
    { name: 'base/manifest/AndroidManifest.xml', data: await fixture(`manifests/${options.manifest ?? 'release'}.pb`) },
  ]
  if (bundle) files.push({ name: 'base/assets/main.js', data: bundle })
  const path = join(dir, 'example.aab')
  await writeFile(path, zipOf(files))
  return path
}

/** The React Native identity resource of `platform`, with `patch` applied. A patch value of `undefined` removes the field. */
export async function rnResource(
  platform: 'ios' | 'android',
  patch: Record<string, unknown> = {},
): Promise<Uint8Array> {
  const base = JSON.parse(await Bun.file(join(here, `rn/torq-binary.${platform}.json`)).text()) as Record<
    string,
    unknown
  >
  return bytes(JSON.stringify({ ...base, ...patch }))
}

export interface RnOptions {
  /** The embedded bundle; `null` leaves it out. */
  bundle?: Uint8Array | null
  /** The resource bytes, or `null` for none. */
  resource?: Uint8Array | null
  /** iOS: the resource sits under `Frameworks/ReactNativeTorq.framework/`, as with `use_frameworks!`. */
  frameworks?: boolean
  /** iOS: a second copy of the resource, under the other location. */
  both?: boolean
  /** iOS: another copy of the resource under this folder of the app, such as `AppClips/Clip.app`. */
  extra?: string
  plist?: PlistFixture | Uint8Array
  manifest?: ManifestFixture
}

const IOS_ROOT = 'ReactNativeTorq.bundle/torq-binary.json'
const IOS_FRAMEWORK = 'Frameworks/ReactNativeTorq.framework/ReactNativeTorq.bundle/torq-binary.json'

async function rnParts(platform: 'ios' | 'android', options: RnOptions) {
  const resource = options.resource === undefined ? await rnResource(platform) : options.resource
  const bundle = options.bundle === undefined ? rnHermes() : options.bundle
  return { resource, bundle }
}

export async function writeRnIpa(dir: string, options: RnOptions = {}): Promise<string> {
  const { resource, bundle } = await rnParts('ios', options)
  const app = 'Payload/Example.app'
  const files: ZipFile[] = [{ name: `${app}/Info.plist`, data: await plistBytes(options.plist) }]
  if (resource) {
    if (options.frameworks || options.both) files.push({ name: `${app}/${IOS_FRAMEWORK}`, data: resource })
    if (!options.frameworks || options.both) files.push({ name: `${app}/${IOS_ROOT}`, data: resource })
    if (options.extra) files.push({ name: `${app}/${options.extra}/${IOS_ROOT}`, data: resource })
  }
  if (bundle) files.push({ name: `${app}/main.jsbundle`, data: bundle })
  const path = join(dir, 'Rn.ipa')
  await writeFile(path, zipOf(files))
  return path
}

export async function writeRnApp(dir: string, options: RnOptions = {}): Promise<string> {
  const { resource, bundle } = await rnParts('ios', options)
  const path = join(dir, 'Rn.app')
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'Info.plist'), await plistBytes(options.plist))
  if (resource) {
    const at = join(path, options.frameworks ? IOS_FRAMEWORK : IOS_ROOT)
    await mkdir(join(at, '..'), { recursive: true })
    await writeFile(at, resource)
  }
  if (bundle) await writeFile(join(path, 'main.jsbundle'), bundle)
  return path
}

export async function writeRnApk(dir: string, options: RnOptions = {}): Promise<string> {
  const { resource, bundle } = await rnParts('android', options)
  const files: ZipFile[] = [
    { name: 'AndroidManifest.xml', data: await fixture(`manifests/${options.manifest ?? 'release'}.axml`) },
  ]
  if (resource) files.push({ name: 'assets/torq-binary.json', data: resource })
  if (bundle) files.push({ name: 'assets/index.android.bundle', data: bundle })
  const path = join(dir, 'rn.apk')
  await writeFile(path, zipOf(files))
  return path
}

export async function writeRnAab(dir: string, options: RnOptions = {}): Promise<string> {
  const { resource, bundle } = await rnParts('android', options)
  const files: ZipFile[] = [
    { name: 'base/manifest/AndroidManifest.xml', data: await fixture(`manifests/${options.manifest ?? 'release'}.pb`) },
  ]
  if (resource) files.push({ name: 'base/assets/torq-binary.json', data: resource })
  if (bundle) files.push({ name: 'base/assets/index.android.bundle', data: bundle })
  const path = join(dir, 'rn.aab')
  await writeFile(path, zipOf(files))
  return path
}

/**
 * A Hermes file as far as the register check reads it: the 12-byte header (version `version`), the 20-byte source hash
 * (`hash` repeated), a file length, then `tail`, which stands for what the bytecode holds after the header, such as
 * hermesc's record of its input path.
 */
export function rnHermes(options: { version?: number; hash?: number; tail?: string } = {}): Uint8Array {
  const tail = bytes(options.tail ?? '/Users/a/DerivedData/Build/Products/Release-iphonesimulator/main.jsbundle')
  return new Uint8Array([
    0xc6,
    0x1f,
    0xbc,
    0x03,
    0xc1,
    0x03,
    0x19,
    0x1f,
    options.version ?? 96,
    0,
    0,
    0,
    ...new Array<number>(20).fill(options.hash ?? 0x11),
    ...[tail.length & 255, tail.length >> 8, 0, 0],
    ...tail,
  ])
}
