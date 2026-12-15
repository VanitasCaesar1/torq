import { describe, expect, test } from 'bun:test'
import { ManifestError, canonicalJson, canonicalManifest, parseManifest, sha256Hex } from '../src'
import { sampleManifest } from './helpers'

describe('canonicalJson', () => {
  test('is independent of key insertion order at every level', () => {
    const a = { b: 1, a: { d: [1, { z: 1, y: 2 }], c: 'x' } }
    const b = { a: { c: 'x', d: [1, { y: 2, z: 1 }] }, b: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(canonicalJson(a)).toBe('{"a":{"c":"x","d":[1,{"y":2,"z":1}]},"b":1}')
  })

  test('leaves out undefined fields and has no whitespace', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}')
  })

  test('leaves out an empty optional message in a manifest', () => {
    expect(canonicalManifest(sampleManifest({ message: '' }))).toBe(canonicalManifest(sampleManifest()))
    expect(canonicalManifest(sampleManifest())).not.toContain('message')
    expect(canonicalManifest(sampleManifest({ message: 'fix' }))).toContain('"message":"fix"')
  })

  test('escapes strings as JSON', () => {
    expect(canonicalJson({ k: 'a"b\né' })).toBe('{"k":"a\\"b\\né"}')
  })
})

describe('sha256Hex', () => {
  test('matches the known digest of abc', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(await sha256Hex('abc'))
  })
})

describe('parseManifest', () => {
  test('round trips a canonical manifest', () => {
    const manifest = sampleManifest({ message: 'hello' })
    expect(parseManifest(canonicalManifest(manifest))).toEqual(manifest)
  })

  test('accepts a UUIDv7 produced by Bun', () => {
    const manifest = sampleManifest({ id: Bun.randomUUIDv7() })
    expect(parseManifest(canonicalManifest(manifest)).id).toBe(manifest.id)
  })

  const bad: [string, (m: Record<string, any>) => void][] = [
    ['v', (m) => (m.v = 2)],
    ['id not v7', (m) => (m.id = '0193a5c0-7b3e-4c1a-8f2d-3b5e9a1c4d6f')],
    ['id garbage', (m) => (m.id = 'nope')],
    ['keyId length', (m) => (m.keyId = 'abc')],
    ['keyId uppercase', (m) => (m.keyId = 'A1B2C3D4')],
    ['appId uppercase', (m) => (m.appId = 'MyApp')],
    ['appId too long', (m) => (m.appId = 'a'.repeat(65))],
    ['platform', (m) => (m.platform = 'web')],
    ['channel empty', (m) => (m.channel = '')],
    ['frameworkId short', (m) => (m.frameworkId = 'abc')],
    ['bundle sha', (m) => (m.bundle.sha256 = 'Z'.repeat(64))],
    ['bundle size float', (m) => (m.bundle.size = 1.5)],
    ['bundle size zero', (m) => (m.bundle.size = 0)],
    ['bundle missing', (m) => delete m.bundle],
    ['assets sha', (m) => (m.assets = { sha256: 'Z'.repeat(64), size: 5 })],
    ['assets size float', (m) => (m.assets = { sha256: 'c'.repeat(64), size: 1.5 })],
    ['assets size zero', (m) => (m.assets = { sha256: 'c'.repeat(64), size: 0 })],
    ['assets not an object', (m) => (m.assets = 'c'.repeat(64))],
    ['assets with an extra field', (m) => (m.assets = { sha256: 'c'.repeat(64), size: 5, extra: 1 })],
    ['assets missing size', (m) => (m.assets = { sha256: 'c'.repeat(64) })],
    ['assets null', (m) => (m.assets = null)],
    ['requires missing', (m) => delete m.requires],
    ['requires.classes not array', (m) => (m.requires.classes = 'x')],
    ['requires.images bad name', (m) => (m.requires.images = ['nitro_image_abc'])],
    ['requires.fonts bad name', (m) => (m.requires.fonts = ['nitro_image_' + 'a'.repeat(64)])],
    ['requires.classes duplicate', (m) => (m.requires.classes = ['a', 'a'])],
    ['createdAt', (m) => (m.createdAt = 'yesterday')],
    ['createdAt offset', (m) => (m.createdAt = '2026-12-03T10:00:00+01:00')],
    ['message too long', (m) => (m.message = 'x'.repeat(201))],
    ['message empty', (m) => (m.message = '')],
    ['message not string', (m) => (m.message = 5)],
    ['critical false', (m) => (m.critical = false)],
    ['critical string', (m) => (m.critical = 'true')],
    ['critical number', (m) => (m.critical = 1)],
    ['unknown field', (m) => (m.extra = 1)],
  ]
  for (const [name, mutate] of bad) {
    test(`rejects bad ${name}`, () => {
      const m = JSON.parse(canonicalManifest(sampleManifest()))
      mutate(m)
      expect(() => parseManifest(JSON.stringify(m))).toThrow(ManifestError)
    })
  }

  test('bundle errors keep their messages', () => {
    const messages = (mutate: (m: Record<string, any>) => void) => {
      const m = JSON.parse(canonicalManifest(sampleManifest()))
      mutate(m)
      try {
        parseManifest(JSON.stringify(m))
      } catch (error) {
        return (error as Error).message
      }
      return null
    }
    expect(messages((m) => (m.bundle = 5))).toBe('bundle must be an object')
    expect(messages((m) => (m.bundle.extra = 1))).toBe('bundle: unknown field "extra"')
    expect(messages((m) => (m.bundle.sha256 = 'x'))).toBe('bundle.sha256 is missing or invalid')
    expect(messages((m) => (m.bundle.size = 0))).toBe('bundle.size must be a positive integer')
    expect(messages((m) => (m.assets = { sha256: 'c'.repeat(64), size: 0 }))).toBe(
      'assets.size must be a positive integer',
    )
  })

  test('a manifest with assets round trips, and one without keeps its bytes', () => {
    const assets = { sha256: 'c'.repeat(64), size: 321 }
    const manifest = sampleManifest({ assets })
    const text = canonicalManifest(manifest)
    expect(text).toContain(`"assets":{"sha256":"${'c'.repeat(64)}","size":321}`)
    expect(parseManifest(text)).toEqual(manifest)
    expect(canonicalManifest(sampleManifest({ assets: undefined }))).not.toContain('assets')
    expect(canonicalManifest(sampleManifest())).toBe(canonicalManifest(sampleManifest({ assets: undefined })))
  })

  test('accepts a message of exactly 200 characters', () => {
    const manifest = sampleManifest({ message: 'x'.repeat(200) })
    expect(parseManifest(canonicalManifest(manifest)).message).toHaveLength(200)
  })

  test('round trips critical: true and signs it', () => {
    const manifest = sampleManifest({ critical: true })
    const text = canonicalManifest(manifest)
    expect(text).toContain('"critical":true')
    expect(parseManifest(text)).toEqual(manifest)
  })

  test('a manifest without critical has the bytes it had before', () => {
    const text = canonicalManifest(sampleManifest())
    expect(text).not.toContain('critical')
    expect(canonicalManifest(sampleManifest({ critical: undefined }))).toBe(text)
  })

  test('rejects non-JSON and non-objects', () => {
    expect(() => parseManifest('{')).toThrow(ManifestError)
    expect(() => parseManifest('[]')).toThrow(ManifestError)
    expect(() => parseManifest('null')).toThrow(ManifestError)
  })
})

describe('framework', () => {
  test('a NitroUI manifest has no framework field and its canonical bytes are unchanged', () => {
    const text = canonicalManifest(sampleManifest())
    expect(text).toBe(
      '{"appId":"my-app","bundle":{"sha256":"' +
        'b'.repeat(64) +
        '","size":1234},"channel":"production","createdAt":"2026-12-03T10:00:00.000Z","frameworkId":"' +
        'a'.repeat(64) +
        '","id":"0193a5c0-7b3e-7c1a-8f2d-3b5e9a1c4d6f","keyId":"a1b2c3d4","platform":"ios","requires":{"classes":["my.Native"],"fonts":[],"images":[]},"v":1}',
    )
    expect(canonicalManifest(sampleManifest({ framework: undefined }))).toBe(text)
  })

  test('a react-native manifest includes the field and round trips', () => {
    const manifest = sampleManifest({ framework: 'react-native' })
    const text = canonicalManifest(manifest)
    expect(text).toContain('"framework":"react-native"')
    expect(parseManifest(text)).toEqual(manifest)
  })

  test('a react-native manifest with empty requires parses', () => {
    const manifest = sampleManifest({ framework: 'react-native', requires: { classes: [], images: [], fonts: [] } })
    const parsed = parseManifest(canonicalManifest(manifest))
    expect(parsed.framework).toBe('react-native')
    expect(parsed.requires).toEqual({ classes: [], images: [], fonts: [] })
  })

  test('an explicit nitro-ui and an unknown value are refused', () => {
    const base = JSON.parse(canonicalManifest(sampleManifest()))
    expect(() => parseManifest(JSON.stringify({ ...base, framework: 'nitro-ui' }))).toThrow(ManifestError)
    expect(() => parseManifest(JSON.stringify({ ...base, framework: 'flutter' }))).toThrow(ManifestError)
    expect(() => parseManifest(JSON.stringify({ ...base, framework: 5 }))).toThrow(ManifestError)
  })
})
