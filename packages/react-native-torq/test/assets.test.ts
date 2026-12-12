import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { installAssets, parsePlacement, type ResolveAssetSource } from '../src/assets'

// React Native 0.89.0's own resolver files (test/fixtures/rn-0.89.0, MIT, Flow types removed with flow-remove-types;
// the one other change is marked in AssetSourceResolver.js)
// run against fakes of the files they import. The transformer is tested against the real class, not a copy of its rules.
const fixtures = join(import.meta.dir, 'fixtures/rn-0.89.0')
const fromReactNative = createRequire(createRequire(import.meta.url).resolve('react-native/package.json'))

const device = { os: 'ios', ratio: 2, scriptURL: 'file:///var/App.app/main.jsbundle' as string | null }
const registry: Array<Record<string, unknown>> = []

let resolveAssetSource: ResolveAssetSource & { setCustomSourceTransformer(transformer: unknown): void }

beforeAll(async () => {
  void mock.module(join(fixtures, 'Libraries/Utilities/Platform'), () => ({
    default: {
      get OS() {
        return device.os
      },
    },
  }))
  void mock.module(join(fixtures, 'Libraries/Utilities/PixelRatio'), () => ({ default: { get: () => device.ratio } }))
  void mock.module(join(fixtures, 'Libraries/NativeModules/specs/NativeSourceCode'), () => ({
    default: { getConstants: () => ({ scriptURL: device.scriptURL }) },
  }))
  void mock.module(join(fixtures, 'src/private/assets/AssetRegistry'), () => ({
    AssetRegistry: { getAssetByID: (id: number) => registry[id - 1] },
  }))
  // The package React Native's resolver reads for Android folder names is React Native's own.
  const utils = fromReactNative('@react-native/asset-utils')
  void mock.module('@react-native/asset-utils', () => utils)
})

let loads = 0

/** A fresh `resolveAssetSource`: the module keeps the script URL and its chain of transformers once it has them. */
async function loadResolveAssetSource() {
  loads++
  return (await import(`${join(fixtures, 'Libraries/Image/resolveAssetSource.js')}?load=${loads}`)).default
}

const STORE = 'file:///data/user/0/app/torq/assets/'
const sha = (letter: string) => letter.repeat(64)

function asset(name: string, location: string, scales = [1, 2, 3], type = 'png') {
  return { __packager_asset: true, name, type, scales, httpServerLocation: location, width: 40, height: 30, hash: 'h' }
}

function placementText(placed: Record<string, string>, binaryDir: string | null = 'file:///var/App.app/') {
  return JSON.stringify({ v: 1, storeUrl: STORE, binaryDir, placed })
}

/** Registers `assets` and installs Torq's transformer on a fresh chain. */
function install(text: string, assets: Array<Record<string, unknown>>) {
  registry.length = 0
  registry.push(...assets)
  resolveAssetSource.setCustomSourceTransformer(() => null)
  return installAssets({
    native: { getLoadedAssets: () => text },
    resolveAssetSource,
    platform: device.os,
    dev: false,
  })
}

beforeEach(async () => {
  device.os = 'ios'
  device.ratio = 2
  device.scriptURL = 'file:///var/App.app/main.jsbundle'
  resolveAssetSource = await loadResolveAssetSource()
})

describe('the resolver on iOS', () => {
  const logo = asset('logo', '/assets/src/img')

  test('every scale of a placed image resolves to its asset store file, keeping width, height and scale', () => {
    install(
      placementText({
        'assets/src/img/logo.png': `${sha('a')}.png`,
        'assets/src/img/logo@2x.png': `${sha('b')}.png`,
        'assets/src/img/logo@3x.png': `${sha('c')}.png`,
      }),
      [logo],
    )
    for (const [ratio, file, scale] of [
      [1, 'a', 1],
      [2, 'b', 2],
      [3, 'c', 3],
      [2.5, 'c', 3],
    ] as const) {
      device.ratio = ratio
      expect(resolveAssetSource(1)).toEqual({
        __packager_asset: true,
        width: 40,
        height: 30,
        uri: `${STORE}${sha(file)}.png`,
        scale,
      })
    }
  })

  test('a key that is not placed resolves beside the .app, as the embedded bundle would', () => {
    install(placementText({ 'assets/src/img/other.png': `${sha('a')}.png` }), [logo])
    device.ratio = 3
    expect(resolveAssetSource(1)?.uri).toBe('file:///var/App.app/assets/src/img/logo@3x.png')
  })

  test('an asset from outside the project root has its ../ turned into _, as the bundle command writes it', () => {
    install(placementText({ 'assets/_shared/img/logo@2x.png': `${sha('d')}.png` }), [
      asset('logo', '/assets/../shared/img'),
    ])
    expect(resolveAssetSource(1)?.uri).toBe(`${STORE}${sha('d')}.png`)
  })

  test('an empty answer from getLoadedAssets leaves React Native’s own answer', () => {
    install('', [logo])
    expect(resolveAssetSource(1)?.uri).toBe('file:///var/App.app/assets/src/img/logo@2x.png')
  })

  test('text that is not a placement leaves React Native’s own answer', () => {
    install('not json', [logo])
    expect(resolveAssetSource(1)?.uri).toBe('file:///var/App.app/assets/src/img/logo@2x.png')
  })

  test('placement is read once per runtime', () => {
    let reads = 0
    registry.length = 0
    registry.push(logo)
    resolveAssetSource.setCustomSourceTransformer(() => null)
    installAssets({
      native: {
        getLoadedAssets: () => {
          reads++
          return placementText({})
        },
      },
      resolveAssetSource,
      platform: 'ios',
      dev: false,
    })
    resolveAssetSource(1)
    resolveAssetSource(1)
    expect(reads).toBe(1)
  })
})

describe('the resolver on Android', () => {
  beforeEach(async () => {
    // The embedded bundle's script URL on Android is `assets://index.android.bundle`, which has no folder.
    device.os = 'android'
    device.scriptURL = 'assets://index.android.bundle'
    resolveAssetSource = await loadResolveAssetSource()
  })
  const logo = asset('logo', '/assets/src/img')

  test('a placed image resolves by its drawable folder key', () => {
    device.ratio = 2
    install(placementText({ 'drawable-xhdpi/src_img_logo.png': `${sha('a')}.png` }, null), [logo])
    expect(resolveAssetSource(1)).toMatchObject({ uri: `${STORE}${sha('a')}.png`, width: 40, height: 30, scale: 2 })
  })

  test('a raw font keeps its raw folder key', () => {
    install(placementText({ 'raw/src_fonts_inter.ttf': `${sha('e')}.ttf` }, null), [
      asset('inter', '/assets/src/fonts', [1], 'ttf'),
    ])
    expect(resolveAssetSource(1)?.uri).toBe(`${STORE}${sha('e')}.ttf`)
  })

  test('a key that is not placed resolves by resource name, as the embedded bundle would', () => {
    device.ratio = 3
    install(placementText({}, null), [logo])
    expect(resolveAssetSource(1)?.uri).toBe('src_img_logo')
  })

  test('an empty answer leaves React Native’s own answer', () => {
    install('', [logo])
    expect(resolveAssetSource(1)?.uri).toBe('src_img_logo')
  })
})

describe('parsePlacement', () => {
  test('reads the JSON of "What JavaScript reads back"', () => {
    expect(parsePlacement(placementText({ 'a/b.png': 'x.png' }))).toEqual({
      v: 1,
      storeUrl: STORE,
      binaryDir: 'file:///var/App.app/',
      placed: { 'a/b.png': 'x.png' },
    })
    expect(parsePlacement(placementText({}, null))?.binaryDir).toBeNull()
  })

  test('"" and anything else is no placement', () => {
    for (const text of [
      '',
      'null',
      '[]',
      '{}',
      JSON.stringify({ v: 2, storeUrl: STORE, binaryDir: null, placed: {} }),
      JSON.stringify({ v: 1, storeUrl: 7, binaryDir: null, placed: {} }),
      JSON.stringify({ v: 1, storeUrl: STORE, binaryDir: 7, placed: {} }),
      JSON.stringify({ v: 1, storeUrl: STORE, binaryDir: null, placed: { a: 1 } }),
      JSON.stringify({ v: 1, storeUrl: STORE, binaryDir: null }),
    ]) {
      expect(parsePlacement(text)).toBeNull()
    }
  })
})

describe('the self-check', () => {
  const logo = asset('logo', '/assets/src/img')
  const other = asset('other', '/assets/src/img')

  test('passes while Torq’s transformer answers', () => {
    const assets = install(placementText({ 'assets/src/img/logo@2x.png': `${sha('a')}.png` }), [other, logo])
    expect(assets.selfCheck()).toBeNull()
  })

  test('reports assets:resolver when a later setCustomSourceTransformer replaced the chain', () => {
    const assets = install(placementText({ 'assets/src/img/logo@2x.png': `${sha('a')}.png` }), [other, logo])
    resolveAssetSource.setCustomSourceTransformer(() => null)
    expect(assets.selfCheck()).toBe('assets:resolver')
  })

  test('reports it when the chain was replaced by one that answers its own URL for a placed image', () => {
    const assets = install(placementText({ 'assets/src/img/logo@2x.png': `${sha('a')}.png` }), [logo])
    resolveAssetSource.setCustomSourceTransformer((resolver: { fromSource(uri: string): unknown }) =>
      resolver.fromSource('file:///elsewhere.png'),
    )
    expect(assets.selfCheck()).toBe('assets:resolver')
  })

  test('has nothing to check when the release placed no image, and never reads the registry', () => {
    const assets = install(placementText({}), [logo])
    resolveAssetSource.setCustomSourceTransformer(() => null)
    expect(assets.selfCheck()).toBeNull()
  })

  test('has nothing to check for the embedded bundle', () => {
    expect(install('', [logo]).selfCheck()).toBeNull()
  })

  test('has nothing to check when no asset is registered', () => {
    const assets = install(placementText({ 'assets/src/img/logo@2x.png': `${sha('a')}.png` }), [])
    expect(assets.selfCheck()).toBeNull()
  })

  test('passes when the placed asset is not among the registered ones', () => {
    const assets = install(placementText({ 'assets/src/img/gone@2x.png': `${sha('a')}.png` }), [other])
    expect(assets.selfCheck()).toBeNull()
  })

  test('warns in a development build', () => {
    registry.length = 0
    registry.push(logo)
    resolveAssetSource.setCustomSourceTransformer(() => null)
    const assets = installAssets({
      native: { getLoadedAssets: () => placementText({ 'assets/src/img/logo@2x.png': `${sha('a')}.png` }) },
      resolveAssetSource,
      platform: 'ios',
      dev: true,
    })
    resolveAssetSource.setCustomSourceTransformer(() => null)
    const warnings: unknown[][] = []
    const warn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      expect(assets.selfCheck()).toBe('assets:resolver')
    } finally {
      console.warn = warn
    }
    expect(warnings).toHaveLength(1)
  })
})
