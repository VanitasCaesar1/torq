import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '../src/context'
import {
  hostPins,
  installedPackages,
  installSdk,
  realInstallDeps,
  sdkDir,
  type InstallDeps,
} from '../src/sim/sdk/install'
import { PINS } from '../src/sim/sdk/pins'
import { zipOf } from './fixtures/artifacts/make-fixtures'
import { makeContext } from './helpers'
import { LICENCE, pinOf, startHost, type Host } from './sim-download-fake'

let host: Host
let home: string
let errors: string[]
let questions: string[]
let waits: number[]

beforeEach(() => {
  host = startHost()
  home = mkdtempSync(join(tmpdir(), 'torq-sim-home-'))
  errors = []
  questions = []
  waits = []
})
afterEach(() => host.stop())

function context(confirmation?: boolean): Context {
  const env = { HOME: home, PATH: process.env.PATH }
  const { ctx } = makeContext(home, env, undefined, undefined, confirmation, questions)
  return { ...ctx, err: (line) => errors.push(line) }
}

const deps = (over: Partial<InstallDeps> = {}): InstallDeps => ({
  ...realInstallDeps,
  pins: host.pins,
  stdinIsTerminal: () => true,
  sleep: async (ms) => void waits.push(ms),
  ...over,
})

const install = (over: Partial<InstallDeps> = {}, image: 'google_apis' | 'plain' = 'google_apis') =>
  installSdk(context(), { image, accept: true }, deps(over))

const sdk = () => sdkDir({ HOME: home })
const inSdk = (...parts: string[]) => join(sdk(), ...parts)
/** Everything under the SDK folder that is a file. */
const filesInSdk = (): string[] =>
  existsSync(sdk())
    ? readdirSync(sdk(), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
    : []
const leftovers = () => readdirSync(sdk()).filter((name) => name.startsWith('.setup-'))

describe('the pins', () => {
  test('name a package on dl.google.com with its size and SHA-1', () => {
    for (const pin of [PINS.emulator, PINS.platformTools, PINS.images.google_apis, PINS.images.plain]) {
      expect(pin.url).toStartWith('https://dl.google.com/android/repository/')
      expect(pin.size).toBeGreaterThan(1_000_000)
      expect(pin.sha1).toMatch(/^[0-9a-f]{40}$/)
      expect(pin.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(PINS.images.plain.tag).toBe('default')
  })
})

describe('installSdk', () => {
  test('lays the packages out as the emulator expects and leaves nothing else', async () => {
    const installed = await install()

    expect(installed).toEqual([
      host.pins.emulator.title,
      host.pins.platformTools.title,
      host.pins.images.google_apis.title,
    ])
    expect(existsSync(inSdk('emulator', 'emulator'))).toBe(true)
    expect(existsSync(inSdk('platform-tools', 'adb'))).toBe(true)
    expect(existsSync(inSdk('system-images', 'android-35', 'google_apis', 'x86_64', 'system.img'))).toBe(true)
    expect(existsSync(inSdk('platforms'))).toBe(true)
    expect(leftovers()).toEqual([])
    expect(await installedPackages({ HOME: home }, host.pins)).toEqual({
      emulator: true,
      platformTools: true,
      images: ['google_apis'],
    })
    expect(errors).toContain(`Downloading ${host.pins.emulator.title} (0 MB)`)
  })

  test("lays a sim host's folder out so the emulator finds no adb in it", async () => {
    const dir = join(home, 'sdk-volume')
    const pins = hostPins(host.pins)
    await installSdk(context(), { image: 'google_apis', accept: true, dir }, deps({ pins }))

    expect(existsSync(join(dir, 'android', 'emulator', 'emulator'))).toBe(true)
    expect(existsSync(join(dir, 'android', 'system-images', 'android-35', 'google_apis', 'x86_64'))).toBe(true)
    expect(existsSync(join(dir, 'tools', 'adb'))).toBe(true)
    expect(existsSync(join(dir, 'android', 'platform-tools'))).toBe(false)
    expect(await installedPackages({}, pins, dir)).toEqual({
      emulator: true,
      platformTools: true,
      images: ['google_apis'],
    })
    expect(existsSync(sdk())).toBe(false)
  })

  test('a second run downloads nothing and asks nothing', async () => {
    await install()
    host.requests.length = 0

    expect(await installSdk(context(), { image: 'google_apis', accept: false }, deps())).toEqual([])
    expect(host.requests).toEqual([])
    expect(questions).toEqual([])
  })

  test('the other image adds only itself', async () => {
    await install()
    host.requests.length = 0

    expect(await install({}, 'plain')).toEqual([host.pins.images.plain.title])
    expect(host.requests).toEqual(['/plain.zip'])
    expect((await installedPackages({ HOME: home }, host.pins)).images).toEqual(['google_apis', 'plain'])
  })

  test('a changed pin installs the new version and removes the old', async () => {
    await install()
    const bytes = zipOf([{ name: 'emulator/newer', data: 'newer' }])
    host.files.set('/emulator-2.zip', bytes)
    const pins = { ...host.pins, emulator: pinOf(host.url, host.pins.emulator, '/emulator-2.zip', bytes) }

    expect(await install({ pins })).toEqual([pins.emulator.title])
    expect(readdirSync(inSdk('emulator')).sort()).toEqual(['.torq-pin.json', 'newer'])
    expect(leftovers()).toEqual([])
  })

  test('an image that moves to another Android version leaves no old folder', async () => {
    await install()
    const bytes = zipOf([{ name: 'x86_64/system.img', data: '36' }])
    host.files.set('/google_apis-36.zip', bytes)
    const next = {
      ...pinOf(host.url, host.pins.images.google_apis, '/google_apis-36.zip', bytes),
      path: 'system-images/android-36/google_apis/x86_64',
      api: 36,
    }

    await install({ pins: { ...host.pins, images: { ...host.pins.images, google_apis: next } } })

    expect(readdirSync(inSdk('system-images'))).toEqual(['android-36'])
  })

  test.each([
    ['SHA-1', { sha1: 'f'.repeat(40) }],
    ['SHA-256', { sha256: 'f'.repeat(64) }],
  ])('a wrong %s is refused after three tries and nothing stays', async (name, wrong) => {
    const pins = { ...host.pins, emulator: { ...host.pins.emulator, ...wrong } }

    await expect(install({ pins })).rejects.toThrow(`its ${name} does not match the pin`)
    expect(host.requests.filter((path) => path === '/emulator.zip')).toHaveLength(3)
    expect(waits).toEqual([2000, 4000])
    expect(filesInSdk()).toEqual([])
  })

  test('a SHA-256 that matches is accepted', async () => {
    const bytes = host.files.get('/emulator.zip') as Uint8Array
    const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

    await install({ pins: { ...host.pins, emulator: { ...host.pins.emulator, sha256 } } })

    expect(existsSync(inSdk('emulator', 'emulator'))).toBe(true)
  })

  test.each([
    [-1, 'the server sent more than'],
    [1, 'the download stopped after'],
  ])('a size off by %d is refused', async (off, message) => {
    const pins = { ...host.pins, emulator: { ...host.pins.emulator, size: host.pins.emulator.size + off } }

    await expect(install({ pins })).rejects.toThrow(message)
    expect(filesInSdk()).toEqual([])
  })

  test('a server error is tried again', async () => {
    const bytes = host.files.get('/emulator.zip') as Uint8Array
    let asked = 0
    host.files.set('/emulator.zip', () => (++asked === 1 ? new Response('no', { status: 503 }) : new Response(bytes)))

    await install()

    expect(errors).toContain('  the server answered 503. Trying again (2 of 3)')
    expect(existsSync(inSdk('emulator', 'emulator'))).toBe(true)
  })

  test('a download that stalls half way is given up, and nothing stays', async () => {
    const bytes = host.files.get('/emulator.zip') as Uint8Array
    host.files.set(
      '/emulator.zip',
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(bytes.slice(0, bytes.length / 2)),
          }),
        ),
    )

    await expect(install({ idleMs: 100 })).rejects.toThrow('nothing arrived for 0.1 seconds')
    expect(filesInSdk()).toEqual([])
  })

  test('a run killed half way leaves no half install, and the next one clears it up', async () => {
    const bytes = host.files.get('/tools.zip') as Uint8Array
    host.files.set(
      '/tools.zip',
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(bytes.slice(0, bytes.length / 2)),
          }),
        ),
    )
    const script = join(home, 'setup.ts')
    writeFileSync(
      script,
      `import { installSdk, realInstallDeps } from ${JSON.stringify(join(import.meta.dir, '../src/sim/sdk/install.ts'))}
const ctx = { env: process.env, err: () => {}, fetch }
await installSdk(ctx as never, { image: 'google_apis', accept: true }, { ...realInstallDeps, pins: ${JSON.stringify(host.pins)} })
`,
    )
    const child = Bun.spawn([process.execPath, script], { env: { HOME: home, PATH: process.env.PATH ?? '' } })
    while (!host.requests.includes('/tools.zip')) await Bun.sleep(20)
    await Bun.sleep(100)
    child.kill('SIGKILL')
    await child.exited

    expect(existsSync(inSdk('emulator', 'emulator'))).toBe(true)
    expect(existsSync(inSdk('platform-tools'))).toBe(false)
    expect(leftovers()).toHaveLength(1)

    host.files.set('/tools.zip', bytes)
    expect(await install()).toEqual([host.pins.platformTools.title, host.pins.images.google_apis.title])
    expect(leftovers()).toEqual([])
  })

  test('a slower setup does not replace what a faster one put there, which an emulator may run from', async () => {
    let first = 0
    const unzip: InstallDeps['unzip'] = async (...args) => {
      if (first === 0) {
        first = -1
        await install()
        first = statSync(inSdk('emulator')).ino
      }
      return realInstallDeps.unzip(...args)
    }
    await install({ unzip })
    expect(statSync(inSdk('emulator')).ino).toBe(first)
    expect(leftovers()).toEqual([])
    // It asked for nothing that was there by then.
    expect(host.requests.filter((path) => path === '/tools.zip')).toHaveLength(1)
  })

  test('a live run keeps its work folder, and one of process 1 is from a container that was killed', async () => {
    const other = inSdk(`.setup-${process.pid}-abc`)
    mkdirSync(other, { recursive: true })
    const old = inSdk('.setup-1-abc')
    mkdirSync(old, { recursive: true })

    await install()

    expect(existsSync(other)).toBe(true)
    expect(existsSync(old)).toBe(false)
  })

  test('an unzip that fails leaves nothing behind', async () => {
    const unzip: InstallDeps['unzip'] = async (_argv, { onLine }) => {
      onLine('write error (disk full?)')
      return 50
    }

    await expect(install({ unzip })).rejects.toThrow('write error (disk full?). Check the free disk space')
    expect(filesInSdk()).toEqual([])
  })

  test('without unzip nothing is downloaded', async () => {
    await expect(install({ which: () => null })).rejects.toThrow('sudo apt-get install unzip')
    expect(host.requests).toEqual([])
  })

  test('says how far a large download is, every tenth', async () => {
    const bytes = zipOf([{ name: 'emulator/big', data: new Uint8Array(60_000_000), method: 0 }])
    host.files.set('/big.zip', bytes)

    await install({ pins: { ...host.pins, emulator: pinOf(host.url, host.pins.emulator, '/big.zip', bytes) } })

    const lines = errors.filter((line) => line.includes('% of 60 MB'))
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.length).toBeLessThanOrEqual(9)
    for (const line of lines) expect(line).toMatch(/^  [1-9]0% of 60 MB$/)
    expect(new Set(lines).size).toBe(lines.length)
  })
})

describe('the licence', () => {
  const ask = (confirmation: boolean | undefined, over: Partial<InstallDeps> = {}) =>
    installSdk(context(confirmation), { image: 'google_apis', accept: false }, deps(over))

  test("shows Google's own text and asks", async () => {
    await ask(true)

    expect(errors[0]).toBe(LICENCE)
    expect(questions).toEqual(["Do you accept Google's Android SDK licence above?"])
    expect(existsSync(inSdk('emulator', 'emulator'))).toBe(true)
  })

  test('a no downloads no package', async () => {
    await expect(ask(false)).rejects.toThrow('the licence was not accepted, so nothing was downloaded')
    expect(host.requests).toEqual(['/repository.xml'])
    expect(filesInSdk()).toEqual([])
  })

  test('without a terminal it names the flag and asks for nothing', async () => {
    await expect(ask(true, { stdinIsTerminal: () => false })).rejects.toThrow('pass --accept-android-licenses')
    expect(host.requests).toEqual([])
    expect(questions).toEqual([])
  })

  test('a list without the licence is refused', async () => {
    host.files.set('/repository.xml', new TextEncoder().encode('<sdk/>'))

    await expect(ask(true)).rejects.toThrow('has no licence "android-sdk-license"')
    expect(questions).toEqual([])
  })

  test('a list that can not be fetched is refused', async () => {
    host.files.delete('/repository.xml')

    await expect(ask(true)).rejects.toThrow("could not get Google's licence")
  })

  test('the flag agrees without fetching the text', async () => {
    await install()

    expect(host.requests).not.toContain('/repository.xml')
    expect(readFileSync(inSdk('emulator', '.torq-pin.json'), 'utf8')).toContain(host.pins.emulator.sha1)
  })
})
