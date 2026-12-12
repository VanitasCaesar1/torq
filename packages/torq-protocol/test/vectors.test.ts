import { expect, test } from 'bun:test'
import { keyIdOf, parseManifest, verifyManifest } from '../src'
import vectors from './vectors/signing.json'

test('signing vectors have 21 valid and 3 invalid cases that verify as labelled', async () => {
  expect(vectors.filter((v) => v.valid)).toHaveLength(21)
  expect(vectors.filter((v) => !v.valid)).toHaveLength(3)
  for (const v of vectors) {
    expect(await verifyManifest(v.manifest, v.signature, v.publicSpkiBase64)).toBe(v.valid)
    if (v.valid) {
      const spki = Uint8Array.from(atob(v.publicSpkiBase64), (c) => c.charCodeAt(0))
      expect(parseManifest(v.manifest).keyId).toBe(await keyIdOf(spki))
    }
  }
})

test('the react-native vector is a manifest without assets and with empty requires', () => {
  const vector = vectors.find((v) => v.name === 'valid: react-native manifest without assets')
  const manifest = parseManifest(vector?.manifest ?? '')
  expect(manifest.framework).toBe('react-native')
  expect(manifest.requires).toEqual({ classes: [], images: [], fonts: [] })
  expect(vector?.manifest).not.toContain('assets')
})
