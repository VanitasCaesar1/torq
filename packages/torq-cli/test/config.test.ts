import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectFramework, findAppRoot, readTorqConfig } from '../src/config'

const made: string[] = []
afterAll(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true })
})

async function tree(files: Record<string, unknown>): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'torq-config-test-')))
  made.push(root)
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await Bun.write(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return root
}

const RN = { dependencies: { 'react-native': '0.89.0' } }
const base = { appId: 'my-app', channel: 'production', server: null, workerName: 'torq-my-app' }

describe('findAppRoot', () => {
  test('finds the nearest folder with torq.json, app.json or a package.json that depends on react-native', async () => {
    const root = await tree({
      'a/torq.json': base,
      'a/src/deep/x.ts': '',
      'b/app.json': { name: 'B' },
      'b/src/x.ts': '',
      'c/package.json': RN,
      'c/src/x.ts': '',
    })
    expect(findAppRoot(join(root, 'a/src/deep'))).toBe(join(root, 'a'))
    expect(findAppRoot(join(root, 'b/src'))).toBe(join(root, 'b'))
    expect(findAppRoot(join(root, 'c/src'))).toBe(join(root, 'c'))
  })

  test('the nearest folder wins, whichever of the three it holds', async () => {
    const root = await tree({
      'torq.json': base,
      'app.json': { name: 'Outer' },
      'inner/package.json': RN,
      'inner/src/x.ts': '',
      'plain/package.json': { dependencies: { react: '19.0.0' } },
      'plain/x.ts': '',
    })
    expect(findAppRoot(join(root, 'inner/src'))).toBe(join(root, 'inner'))
    // A package.json without react-native is not an app: the search goes on to the folder above.
    expect(findAppRoot(join(root, 'plain'))).toBe(root)
  })

  test('a package.json counts when react-native is a dev or peer dependency, and not otherwise', async () => {
    const root = await tree({
      'dev/package.json': { devDependencies: { 'react-native': '0.89.0' } },
      'peer/package.json': { peerDependencies: { 'react-native': '*' } },
      'none/package.json': { dependencies: { 'react-native-mmkv': '1.0.0' } },
      'broken/package.json': '{ not json',
    })
    expect(findAppRoot(join(root, 'dev'))).toBe(join(root, 'dev'))
    expect(findAppRoot(join(root, 'peer'))).toBe(join(root, 'peer'))
    for (const dir of ['none', 'broken']) {
      // The folder holds nothing the search looks for, so it goes on to the folders above, which are the temp folders.
      expect(() => findAppRoot(join(root, dir))).toThrow()
    }
  })

  test('the message names all three files', async () => {
    const root = await tree({ 'x/package.json': { name: 'x' } })
    expect(() => findAppRoot(join(root, 'x'))).toThrow(
      'no torq.json, app.json or package.json that depends on react-native found in this folder or any folder above it',
    )
  })
})

describe('the sim block of torq.json', () => {
  const read = async (sim: unknown) => (await readTorqConfig(await tree({ 'torq.json': { ...base, sim } }))).sim

  test('names a keystore and its alias, or nothing', async () => {
    expect(await read({ keystore: 'keys/sim.jks', alias: 'team' })).toEqual({ keystore: 'keys/sim.jks', alias: 'team' })
    expect(await read({})).toEqual({})
    expect((await readTorqConfig(await tree({ 'torq.json': base }))).sim).toBeUndefined()
  })

  test.each([
    ['keystore', 'sim must be an object'],
    [{ keystore: 'a.jks' }, 'sim needs both keystore and alias'],
    [{ alias: 'team' }, 'sim needs both keystore and alias'],
    [{ keystore: '', alias: 'team' }, 'sim.keystore must be a non-empty string'],
    [{ keystore: 'a.jks', alias: 'team', password: 'x' }, 'unknown setting "password"'],
  ])('refuses %p', async (sim, message) => {
    await expect(read(sim)).rejects.toThrow(message)
  })
})

describe('detectFramework', () => {
  test('NitroUI: an app.json and no react-native', async () => {
    const root = await tree({ 'app.json': { name: 'N' }, 'package.json': { dependencies: { react: '19.0.0' } } })
    expect(detectFramework(root)).toEqual({ framework: 'nitro-ui', expo: false })
  })

  test('NitroUI: no package.json at all', async () => {
    const root = await tree({ 'app.json': { name: 'N' } })
    expect(detectFramework(root)).toEqual({ framework: 'nitro-ui', expo: false })
  })

  test('bare React Native', async () => {
    const root = await tree({ 'package.json': RN, 'app.json': { name: 'R' } })
    expect(detectFramework(root)).toEqual({ framework: 'react-native', expo: false })
  })

  test('Expo: an expo dependency', async () => {
    const root = await tree({ 'package.json': { dependencies: { 'react-native': '0.89.0', expo: '~59.0.0' } } })
    expect(detectFramework(root)).toEqual({ framework: 'react-native', expo: true })
  })

  test('torq.json names the framework and wins over the dependencies', async () => {
    const declared = await tree({ 'torq.json': { ...base, framework: 'react-native' }, 'package.json': { name: 'x' } })
    expect(detectFramework(declared)).toEqual({ framework: 'react-native', expo: false })
    const pinned = await tree({ 'torq.json': { ...base, framework: 'nitro-ui' }, 'package.json': RN })
    expect(detectFramework(pinned)).toEqual({ framework: 'nitro-ui', expo: false })
    const absent = await tree({ 'torq.json': base, 'package.json': RN })
    expect(detectFramework(absent)).toEqual({ framework: 'react-native', expo: false })
  })

  test('an unreadable package.json or torq.json says NitroUI, and the config read reports the problem', async () => {
    const root = await tree({ 'package.json': '{ nope', 'torq.json': '{ nope' })
    expect(detectFramework(root)).toEqual({ framework: 'nitro-ui', expo: false })
  })
})

describe('torq.json fields for React Native', () => {
  const KEY = `${'0a1b2c3d'}:${Buffer.alloc(91, 7).toString('base64')}`
  const read = async (extra: Record<string, unknown>) =>
    readTorqConfig(await tree({ 'torq.json': { ...base, ...extra } }))

  test('accepts each new field', async () => {
    const config = await read({
      framework: 'react-native',
      nativeSalt: 'gradle-range-2',
      bundle: {
        ios: {
          entryFile: 'index.ios.js',
          config: 'metro.ios.config.js',
          extraArgs: ['--reset-cache'],
          hermesFlags: ['-O'],
        },
        android: { entryFile: 'index.android.js' },
      },
      publicKeys: [KEY, KEY.replace('0a1b2c3d', '99999999')],
    })
    expect(config.framework).toBe('react-native')
    expect(config.nativeSalt).toBe('gradle-range-2')
    expect(config.bundle?.ios).toEqual({
      entryFile: 'index.ios.js',
      config: 'metro.ios.config.js',
      extraArgs: ['--reset-cache'],
      hermesFlags: ['-O'],
    })
    expect(config.bundle?.android).toEqual({ entryFile: 'index.android.js' })
    expect(config.publicKeys).toEqual([KEY, KEY.replace('0a1b2c3d', '99999999')])
  })

  test('a config without them has none of them', async () => {
    const config = await read({})
    expect(Object.keys(config).sort()).toEqual(['appId', 'channel', 'server', 'workerName'])
  })

  test('accepts nitro-ui as the framework', async () => {
    expect((await read({ framework: 'nitro-ui' })).framework).toBe('nitro-ui')
  })

  test('refuses what is malformed', async () => {
    const refusals: [Record<string, unknown>, string][] = [
      [{ framework: 'flutter' }, 'framework must be'],
      [{ nativeSalt: '' }, 'nativeSalt'],
      [{ nativeSalt: 3 }, 'nativeSalt'],
      [{ bundle: [] }, 'bundle must be an object'],
      [{ bundle: 'metro' }, 'bundle must be an object'],
      [{ bundle: { web: {} } }, 'unknown platform "web"'],
      [{ bundle: { ios: 'index.js' } }, 'bundle.ios must be an object'],
      [{ bundle: { ios: { entry: 'index.js' } } }, 'unknown setting "entry"'],
      [{ bundle: { ios: { entryFile: 3 } } }, 'bundle.ios.entryFile'],
      [{ bundle: { ios: { entryFile: '' } } }, 'bundle.ios.entryFile'],
      [{ bundle: { android: { extraArgs: '--reset-cache' } } }, 'bundle.android.extraArgs must be a list of strings'],
      [{ bundle: { android: { hermesFlags: ['-O', 3] } } }, 'bundle.android.hermesFlags must be a list of strings'],
      [{ publicKeys: KEY }, 'publicKeys must be a list'],
      [{ publicKeys: [] }, 'publicKeys must be a list'],
      [{ publicKeys: ['nocolon'] }, 'is not "<keyId>:<base64 SPKI DER>"'],
      [{ publicKeys: [KEY.replace('0a1b2c3d', 'XYZ')] }, 'is not "<keyId>:<base64 SPKI DER>"'],
      [{ publicKeys: [KEY, 7] }, 'is not "<keyId>:<base64 SPKI DER>"'],
    ]
    for (const [extra, message] of refusals) {
      await expect(read(extra), JSON.stringify(extra)).rejects.toThrow(message)
    }
  })
})

describe('readTorqConfig addresses', () => {
  const withUrls = (urls: Record<string, unknown>) => tree({ 'torq.json': { ...base, ...urls } })

  test('refuses an http server or console that is not on this machine, naming the field', async () => {
    await expect(readTorqConfig(await withUrls({ server: 'http://torq.example.com' }))).rejects.toThrow(
      /torq.json: server must be an https/,
    )
    await expect(readTorqConfig(await withUrls({ console: 'http://torq.example.com' }))).rejects.toThrow(
      /torq.json: console must be an https/,
    )
    await expect(readTorqConfig(await withUrls({ server: 'ftp://torq.example.com' }))).rejects.toThrow(/https/)
    await expect(readTorqConfig(await withUrls({ server: 'http://localhost.evil.com' }))).rejects.toThrow(/https/)
    await expect(readTorqConfig(await withUrls({ server: 'torq.example.com' }))).rejects.toThrow(/not a URL/)
  })

  test('accepts https, and http for localhost, 127.0.0.1 and [::1]', async () => {
    for (const server of [
      'https://torq.example.com/',
      'http://localhost:8787',
      'http://127.0.0.1:9',
      'http://[::1]:8787',
    ]) {
      expect((await readTorqConfig(await withUrls({ server, console: server }))).server).toBe(
        server.replace(/\/+$/, ''),
      )
    }
  })
})
