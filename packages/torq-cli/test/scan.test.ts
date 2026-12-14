import { describe, expect, test } from 'bun:test'
import { extractFrameworkId, scanRequirements } from '../src/bundle/scan'
import { FRAMEWORK_ID, sampleAppCode } from './helpers'

const hash = (c: string) => c.repeat(64)

describe('scanRequirements', () => {
  test('finds classes and assets and excludes framework classes', () => {
    const code = sampleAppCode(`
      NitroModules.getHybridClass("storage.MMKV");
      NitroModules.getHybridClass( 'glass.GlassView' );
      NitroModules.getHybridClass("storage.MMKV");
      NitroModules.getHybridClass("HybridObject");
      NitroModules.getHybridClass("NitroModulesProxy");
      NitroModules.getHybridClass("core.Thing");
      NitroModules.getHybridClass("renderer.ImageLoader");
      NitroModules.getHybridClass("navigation.Stack");
      NitroModules.getHybridClass("networking.Http");
      NitroModules.getHybridClass("dev.Tools");
      const a = "nitro_image_${hash('b')}", b = "nitro_webp_${hash('c')}", c = "nitro_font_${hash('d')}";
      const again = "nitro_image_${hash('b')}", short = "nitro_image_abc";
    `)
    expect(scanRequirements(code)).toEqual({
      classes: ['glass.GlassView', 'storage.MMKV'],
      images: [`nitro_image_${hash('b')}`, `nitro_webp_${hash('c')}`],
      fonts: [`nitro_font_${hash('d')}`],
      reportsFrames: false,
      hasAssetsMarker: false,
    })
  })

  test('an app with nothing to require', () => {
    expect(scanRequirements(sampleAppCode())).toEqual({
      classes: [],
      images: [],
      fonts: [],
      reportsFrames: false,
      hasAssetsMarker: false,
    })
  })

  test('reportsFrames is true when the app code holds js_error@, and only then', () => {
    expect(scanRequirements(sampleAppCode('const reason = "js_error@" + frames.join(".")')).reportsFrames).toBe(true)
    expect(scanRequirements(sampleAppCode('const reason = "js_error"')).reportsFrames).toBe(false)
    expect(scanRequirements(sampleAppCode('const reason = "js_error@"')).reportsFrames).toBe(true)
  })

  test('hasAssetsMarker is true when the app code holds __torqAssets, and only then', () => {
    expect(scanRequirements(sampleAppCode('globalThis.__torqAssets = 1')).hasAssetsMarker).toBe(true)
    expect(scanRequirements(sampleAppCode('globalThis.__torqClient = 1')).hasAssetsMarker).toBe(false)
  })
})

describe('extractFrameworkId', () => {
  test('reads the id from the app wrapper', () => {
    expect(extractFrameworkId(sampleAppCode())).toBe(FRAMEWORK_ID)
  })

  test('fails when the check is missing or appears twice', () => {
    expect(() => extractFrameworkId('console.log(1)')).toThrow(/exactly once/)
    expect(() => extractFrameworkId(sampleAppCode() + sampleAppCode())).toThrow(/exactly once/)
  })
})
