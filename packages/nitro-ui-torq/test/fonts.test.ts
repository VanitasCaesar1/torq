import { describe, expect, mock, test } from 'bun:test'
import { fakeNative } from './fakes'

// `updateRuntime` imports the native module, which needs the Nitro runtime. A stand-in loads instead.
const standIn: { current: Record<string, unknown> } = { current: {} }
await mock.module('../src/Torq.nitro', () => ({
  Torq: new Proxy({}, { get: (_t, key) => standIn.current[key as string] }),
}))
const { fontNameOf, registerPlacedFonts } = await import('../src/updateRuntime')
const g = globalThis as any

function bytes(...values: number[]): ArrayBuffer {
  return new Uint8Array(values).buffer
}

/** A native module whose loaded release placed `placed`, and a registry that records each registerFont call. */
function setup(placed: Record<string, string> | null, files: Record<string, ArrayBuffer> = {}) {
  const native = fakeNative()
  const order: string[] = []
  native.getLoadedAssets = () => (placed === null ? '' : JSON.stringify({ v: 1, storeUrl: 'file:///s/', placed }))
  native.readAssetFile = (key: string) => {
    order.push(`read ${key}`)
    if (!(key in files)) throw new Error(`no placed file for ${key}`)
    return files[key]!
  }
  const registered: { name: string; data: ArrayBuffer }[] = []
  const proxy = {
    buildType: 'release' as const,
    hasHybridClass: () => true,
    getHybridClass: (key: string) => {
      expect(key).toBe('renderer.Fonts')
      return {
        registerFont: (name: string, data: ArrayBuffer) => {
          order.push(`register ${name}`)
          registered.push({ name, data })
        },
      }
    },
  }
  return { native, proxy, registered, order }
}

describe('fontNameOf', () => {
  test('answers the name for a fonts/<name>.<format> key and null for any other key', () => {
    expect(fontNameOf('fonts/Inter-abc123.ttf')).toBe('Inter-abc123')
    expect(fontNameOf('fonts/a.b.otf')).toBe('a.b')
    expect(fontNameOf('images/logo.png')).toBeNull()
    expect(fontNameOf('fonts/noformat')).toBeNull()
    expect(fontNameOf('fonts/.ttf')).toBeNull()
    expect(fontNameOf('fonts/sub/X.ttf')).toBeNull()
  })
})

describe('registerPlacedFonts', () => {
  test('registers one font per placed fonts/ key, with the placed bytes, and nothing else', () => {
    const inter = bytes(1, 2, 3)
    const mono = bytes(4, 5)
    const { native, proxy, registered } = setup(
      {
        'fonts/Inter-abc.ttf': 'a'.repeat(64) + '.ttf',
        'fonts/Mono-def.otf': 'b'.repeat(64) + '.otf',
        'images/x.png': 'c.png',
      },
      { 'fonts/Inter-abc.ttf': inter, 'fonts/Mono-def.otf': mono },
    )
    registerPlacedFonts(native, proxy)
    expect(registered).toEqual([
      { name: 'Inter-abc', data: inter },
      { name: 'Mono-def', data: mono },
    ])
  })

  test('an empty answer registers nothing and reads nothing', () => {
    const { native, proxy, registered, order } = setup(null)
    registerPlacedFonts(native, proxy)
    expect(registered).toEqual([])
    expect(order).toEqual([])
  })

  test('a release with a list but no fonts registers nothing', () => {
    const { native, proxy, registered } = setup({ 'images/x.png': 'c.png' })
    registerPlacedFonts(native, proxy)
    expect(registered).toEqual([])
  })

  test('a native module without getLoadedAssets (a binary from before update assets) registers nothing', () => {
    const { proxy, registered } = setup(null)
    registerPlacedFonts({} as any, proxy)
    expect(registered).toEqual([])
  })

  test('a failing read is not caught', () => {
    const { native, proxy } = setup({ 'fonts/Inter-abc.ttf': 'a.ttf' }, {})
    expect(() => registerPlacedFonts(native, proxy)).toThrow('no placed file')
  })

  test('a failing registration is not caught', () => {
    const { native } = setup({ 'fonts/Inter-abc.ttf': 'a.ttf' }, { 'fonts/Inter-abc.ttf': bytes(1) })
    const proxy: any = {
      getHybridClass: () => ({
        registerFont: () => {
          throw new Error('bad font')
        },
      }),
    }
    expect(() => registerPlacedFonts(native, proxy)).toThrow('bad font')
  })
})

describe('module load', () => {
  test('registers the placed fonts when the runtime module loads, before any provider renders', async () => {
    const { native, proxy, registered } = setup({ 'fonts/Inter-abc.ttf': 'a.ttf' }, { 'fonts/Inter-abc.ttf': bytes(9) })
    standIn.current = native as any
    g.NitroModulesProxy = proxy
    try {
      await import(`../src/updateRuntime?${'fonts-at-load'}`)
      expect(registered.map((font) => font.name)).toEqual(['Inter-abc'])
    } finally {
      delete g.NitroModulesProxy
      standIn.current = {}
    }
  })
})
