// `torq sim setup` (docs/designs/simulators.md, "The emulator"): Google's licence, then the pinned packages from Google
// into ~/.torq/sim/sdk/, checked while they stream. Each package is unpacked in a work folder and renamed into its place,
// so a killed run leaves no half install.
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '../../context'
import { CliError } from '../../errors'
import { childEnv } from '../../ship/env'
import { alive } from '../../ship/session'
import { spawnStream, type StreamRunner } from '../../ship/stream'
import { simDir } from '../lock'
import { PINS, SIM_IMAGES, type ImagePackage, type Package, type Pins, type SimImage } from './pins'

type Env = Record<string, string | undefined>

/** Written inside each package's folder. It says which pin the folder came from. */
const MARKER = '.torq-pin.json'
/** A work folder is `.setup-<pid>-<random>`, so the next run can tell a killed run's from a live one's. */
const WORK_PREFIX = '.setup-'
const TERMS = 'https://developer.android.com/studio/terms'
const TRIES = 3
const LICENCE_TIMEOUT_MS = 60_000

export const sdkDir = (env: Env): string => join(simDir(env), 'sdk')

/** The SDK folder of a sim host's image. */
export const HOST_SDK = '/sdk'

/**
 * The host's layout: `android/{emulator,system-images}` and `tools/adb`. An emulator that finds an `adb` in its SDK
 * starts a second server with a port (sim-host.md, "How a slot starts").
 */
export function hostPins(pins: Pins = PINS): Pins {
  const android = <P extends Package>(pin: P): P => ({ ...pin, path: `android/${pin.path}` })
  return {
    ...pins,
    emulator: android(pins.emulator),
    platformTools: { ...pins.platformTools, path: 'tools' },
    images: { google_apis: android(pins.images.google_apis), plain: android(pins.images.plain) },
  }
}

export interface InstallDeps {
  pins: Pins
  unzip: StreamRunner
  which: (tool: string, path: string | undefined) => string | null
  stdinIsTerminal: () => boolean
  sleep: (ms: number) => Promise<void>
  /** A download that sends nothing for this long is tried again. */
  idleMs: number
}

export const realInstallDeps: InstallDeps = {
  pins: PINS,
  unzip: spawnStream,
  which: (tool, path) => Bun.which(tool, { PATH: path ?? '' }),
  stdinIsTerminal: () => process.stdin.isTTY === true,
  sleep: (ms) => Bun.sleep(ms),
  idleMs: 60_000,
}

export interface Installed {
  emulator: boolean
  platformTools: boolean
  images: SimImage[]
}

async function isInstalled(sdk: string, pin: Package): Promise<boolean> {
  const text = await readFile(join(sdk, pin.path, MARKER), 'utf8').catch(() => '')
  try {
    return (JSON.parse(text) as { sha1?: unknown }).sha1 === pin.sha1
  } catch {
    return false
  }
}

/** Which of the pinned packages are there. An older version of one does not count. */
export async function installedPackages(env: Env, pins: Pins = PINS, dir = sdkDir(env)): Promise<Installed> {
  const images: SimImage[] = []
  for (const image of SIM_IMAGES) if (await isInstalled(dir, pins.images[image])) images.push(image)
  return {
    emulator: await isInstalled(dir, pins.emulator),
    platformTools: await isInstalled(dir, pins.platformTools),
    images,
  }
}

// ---- The licence --------------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function unescapeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (whole, name: string) => {
    if (!name.startsWith('#')) return ENTITIES[name] ?? whole
    return String.fromCodePoint(Number(name[1] === 'x' ? `0${name.slice(1)}` : name.slice(1)))
  })
}

/** Google's own text, from its list of packages, so Torq does not redistribute it. */
async function fetchLicence(ctx: Context, { url, id }: Pins['licence']): Promise<string> {
  const read = `Read it at ${TERMS} and pass --accept-android-licenses`
  let xml: string
  try {
    const response = await ctx.fetch(url, { signal: AbortSignal.timeout(LICENCE_TIMEOUT_MS) })
    if (!response.ok) throw new Error(`status ${response.status}`)
    xml = await response.text()
  } catch (error) {
    throw new CliError(`could not get Google's licence from ${url} (${message(error)}). ${read}`)
  }
  const found = new RegExp(`<license id="${id}"[^>]*>([\\s\\S]*?)</license>`).exec(xml)?.[1]
  if (found === undefined) throw new CliError(`${url} has no licence "${id}", so Torq can't show it. ${read}`)
  return unescapeXml(found).trim()
}

async function agreeToLicence(ctx: Context, accept: boolean, deps: InstallDeps): Promise<void> {
  if (accept) {
    ctx.err("You accepted Google's Android SDK licence with --accept-android-licenses.")
    return
  }
  if (!deps.stdinIsTerminal() || ctx.confirm === undefined)
    throw new CliError(
      `standard input is not a terminal, so there is no one to ask about Google's Android SDK licence. Read it at ${TERMS} and pass --accept-android-licenses`,
    )
  ctx.err(await fetchLicence(ctx, deps.pins.licence))
  if (!(await ctx.confirm("Do you accept Google's Android SDK licence above?")))
    throw new CliError('the licence was not accepted, so nothing was downloaded')
}

// ---- One package --------------------------------------------------------------------------------------------------

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const megabytes = (bytes: number): string => `${Math.round(bytes / 1_000_000)} MB`

/** One try: streams `pin.url` into `file`, checking the size and the hashes as the bytes arrive. */
async function fetchFile(ctx: Context, pin: Package, file: string, idleMs: number): Promise<void> {
  const stop = new AbortController()
  let idle: ReturnType<typeof setTimeout> | undefined
  const wait = (): void => {
    clearTimeout(idle)
    idle = setTimeout(() => stop.abort(new Error(`nothing arrived for ${idleMs / 1000} seconds`)), idleMs)
  }
  const sha1 = new Bun.CryptoHasher('sha1')
  const sha256 = new Bun.CryptoHasher('sha256')
  const out = await open(file, 'w')
  try {
    wait()
    const response = await ctx.fetch(pin.url, { signal: stop.signal })
    if (!response.ok || response.body === null) throw new Error(`the server answered ${response.status}`)
    let bytes = 0
    // A line every tenth, for the downloads long enough to wonder about.
    let tenth = 1
    for await (const chunk of response.body) {
      wait()
      bytes += chunk.byteLength
      if (bytes > pin.size) throw new Error(`the server sent more than the ${pin.size} bytes of the pin`)
      sha1.update(chunk)
      sha256.update(chunk)
      await out.writeFile(chunk).catch((error: unknown) => {
        // The disk, not the network: another try would end the same way.
        throw new CliError(`could not write ${file}: ${message(error)}. Free some disk space and run the command again`)
      })
      if (pin.size >= 50_000_000 && bytes >= (pin.size * tenth) / 10 && bytes < pin.size) {
        tenth = Math.floor((bytes * 10) / pin.size)
        ctx.err(`  ${tenth * 10}% of ${megabytes(pin.size)}`)
        tenth += 1
      }
    }
    if (bytes !== pin.size) throw new Error(`the download stopped after ${bytes} of ${pin.size} bytes`)
  } finally {
    clearTimeout(idle)
    await out.close()
  }
  if (sha1.digest('hex') !== pin.sha1) throw new Error('its SHA-1 does not match the pin')
  if (sha256.digest('hex') !== pin.sha256) throw new Error('its SHA-256 does not match the pin')
}

async function download(ctx: Context, pin: Package, file: string, deps: InstallDeps): Promise<void> {
  ctx.err(`Downloading ${pin.title} (${megabytes(pin.size)})`)
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchFile(ctx, pin, file, deps.idleMs)
    } catch (error) {
      if (error instanceof CliError) throw error
      if (attempt === TRIES)
        throw new CliError(
          `could not download ${pin.title} from ${pin.url}: ${message(error)}. Check the network and run the command again`,
        )
      ctx.err(`  ${message(error)}. Trying again (${attempt + 1} of ${TRIES})`)
      await deps.sleep(attempt * 2000)
    }
  }
}

async function installPackage(
  ctx: Context,
  sdk: string,
  pin: Package,
  unzip: string,
  deps: InstallDeps,
): Promise<void> {
  const work = await mkdtemp(join(sdk, `${WORK_PREFIX}${process.pid}-`))
  try {
    const zip = join(work, 'package.zip')
    await download(ctx, pin, zip, deps)
    ctx.err(`Unpacking ${pin.title}`)
    const unpacked = join(work, 'unpacked')
    await mkdir(unpacked)
    const lines: string[] = []
    const code = await deps.unzip([unzip, '-q', zip, '-d', unpacked], {
      cwd: work,
      env: childEnv(ctx.env),
      onLine: (line) => lines.push(line),
    })
    if (code !== 0)
      throw new CliError(
        `unzip could not unpack ${pin.title} (exit ${code}): ${lines.slice(-3).join(' ')}. Check the free disk space and run the command again`,
      )
    await rm(zip)
    const root = join(unpacked, pin.root)
    await writeFile(join(root, MARKER), JSON.stringify({ url: pin.url, sha1: pin.sha1 })).catch(() => {
      throw new CliError(
        `${pin.url} does not hold the folder "${pin.root}", so the pin in this version of Torq is wrong`,
      )
    })
    const target = join(sdk, pin.path)
    // Another setup may have finished meanwhile, and an emulator may run from what it put there.
    if (await isInstalled(sdk, pin)) return
    await mkdir(dirname(target), { recursive: true })
    // An older version moves into the work folder, which is removed below.
    await rename(target, join(work, 'old')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    await rename(root, target).catch(async (error: unknown) => {
      // Another setup put the same package there first.
      if (!(await isInstalled(sdk, pin))) throw error
    })
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/** Removes the work folders of killed runs. */
async function removeLeftovers(sdk: string): Promise<void> {
  for (const name of await readdir(sdk).catch(() => [] as string[])) {
    if (!name.startsWith(WORK_PREFIX)) continue
    const pid = Number.parseInt(name.slice(WORK_PREFIX.length), 10)
    // Process 1 is a setup only in a container, where every run is process 1. This one has made no folder yet.
    if (pid === 1 || (pid > 0 && !alive(pid))) await rm(join(sdk, name), { recursive: true, force: true })
  }
}

/** A pin that moved to another Android version leaves the old image in a folder of its own. */
async function removeOtherVersions(sdk: string, image: ImagePackage): Promise<void> {
  // The image's path ends in `<android-version>/<tag>/<abi>`.
  const images = join(sdk, image.path, '../../..')
  for (const version of await readdir(images).catch(() => [] as string[])) {
    if (version === `android-${image.api}`) continue
    await rm(join(images, version, image.tag), { recursive: true, force: true })
    // Only when nothing else is left in it.
    await rmdir(join(images, version)).catch(() => {})
  }
}

/**
 * Installs the emulator, platform-tools and one image, after the licence. Returns the titles of what it installed, which
 * is nothing when all three are already there.
 */
export async function installSdk(
  ctx: Context,
  { image, accept, dir }: { image: SimImage; accept: boolean; dir?: string },
  deps: InstallDeps = realInstallDeps,
): Promise<string[]> {
  const sdk = dir ?? sdkDir(ctx.env)
  await removeLeftovers(sdk)
  const { emulator, platformTools, images } = deps.pins
  const missing: Package[] = []
  for (const pin of [emulator, platformTools, images[image]]) if (!(await isInstalled(sdk, pin))) missing.push(pin)
  if (missing.length === 0) return []
  const unzip = deps.which('unzip', ctx.env.PATH)
  if (unzip === null)
    throw new CliError(
      'unzip was not found. Install it (on Ubuntu: sudo apt-get install unzip) and run the command again',
    )
  await agreeToLicence(ctx, accept, deps)
  // The emulator takes a folder for an SDK only when it has `platforms` in it.
  await mkdir(join(sdk, 'platforms'), { recursive: true })
  for (const pin of missing) if (!(await isInstalled(sdk, pin))) await installPackage(ctx, sdk, pin, unzip, deps)
  await removeOtherVersions(sdk, images[image])
  return missing.map((pin) => pin.title)
}
