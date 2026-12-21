import { describe, expect, test } from 'bun:test'
import {
  buildSupportFacts,
  joinList,
  loadSupportFacts,
  nitroUiMinors,
  parseNitroUiRange,
  parseSupportRange,
  readManifests,
} from './support'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('parseSupportRange', () => {
  test('a run of 0.x minors', () => {
    expect(parseSupportRange('>=0.88.0 <0.90.0').versions).toEqual(['0.88', '0.89'])
    expect(parseSupportRange('>=0.88.0 <0.91.0').versions).toEqual(['0.88', '0.89', '0.90'])
  })

  test('a run of majors', () => {
    expect(parseSupportRange('>=58.0.0 <60.0.0').versions).toEqual(['58', '59'])
  })

  test('throws on a shape it cannot render', () => {
    for (const range of [
      '^0.88.0',
      '>=0.88.0',
      '>=19',
      '>=0.88.0 <0.88.0',
      '>=0.88.1 <0.90.0',
      '>=58.2.0 <60.0.0',
      '>=1.0.0 <40.0.0',
      '',
    ]) {
      expect(() => parseSupportRange(range)).toThrow(/Cannot render the version range/)
    }
  })
})

describe('a range that crosses a major', () => {
  test('says so', () => {
    expect(() => parseSupportRange('>=0.88.0 <1.0.0')).toThrow(/spans 0\.x and a major/)
  })
})

describe('readManifests', () => {
  test('skips a folder without package.json and throws, naming the file, on a malformed one', () => {
    const root = mkdtempSync(join(tmpdir(), 'torq-manifests-'))
    mkdirSync(join(root, 'packages', 'empty'), { recursive: true })
    mkdirSync(join(root, 'packages', 'good'), { recursive: true })
    writeFileSync(join(root, 'packages', 'good', 'package.json'), '{"name":"good","version":"1.0.0"}')
    expect(readManifests(root).map((manifest) => manifest.name)).toEqual(['good'])
    mkdirSync(join(root, 'packages', 'bad'), { recursive: true })
    writeFileSync(join(root, 'packages', 'bad', 'package.json'), '{"name":')
    expect(() => readManifests(root)).toThrow(/Cannot parse .*bad.package\.json/)
  })
})

describe('joinList', () => {
  test('one, two and three items', () => {
    expect(joinList(['a'])).toBe('a')
    expect(joinList(['a', 'b'])).toBe('a and b')
    expect(joinList(['a', 'b', 'c'])).toBe('a, b and c')
  })
})

describe('NitroUI range', () => {
  test('is read from the constant, and a missing constant throws', () => {
    expect(parseNitroUiRange("export const NITRO_UI_SUPPORTED_RANGE = '>=0.3.0 <0.4.0'\n")).toBe('>=0.3.0 <0.4.0')
    expect(() => parseNitroUiRange('const x = 1')).toThrow(/NITRO_UI_SUPPORTED_RANGE/)
  })

  test('each part must stay inside one minor', () => {
    expect(nitroUiMinors('>=0.3.0 <0.4.0')).toEqual(['0.3'])
    expect(nitroUiMinors('>=0.3.0 <0.4.0 || >=0.7.0 <0.8.0')).toEqual(['0.3', '0.7'])
    expect(() => nitroUiMinors('>=0.3.0 <0.5.0')).toThrow(/spans 2 minors/)
    expect(() => nitroUiMinors('>=0.3.0 <0.4.0 || >=0.7.0 <0.9.0')).toThrow(/spans 2 minors/)
  })

  test('two lines render as one sentence', () => {
    const facts = buildSupportFacts({
      reactNativeRange: '>=0.88.0 <0.90.0',
      expoRange: '>=58.0.0 <60.0.0',
      nitroUiRange: '>=0.3.0 <0.4.0 || >=0.7.0 <0.8.0',
      manifests: [],
    })
    expect(facts.nitroUiText).toBe('NitroUI 0.3.x and 0.7.x')
  })
})

describe('buildSupportFacts', () => {
  test('leaves private packages out and puts torq-cli first', () => {
    const facts = buildSupportFacts({
      reactNativeRange: '>=0.88.0 <0.90.0',
      expoRange: '>=58.0.0 <60.0.0',
      nitroUiRange: '>=0.3.0 <0.4.0',
      manifests: [
        { name: 'react-native-torq', version: '1.0.0', description: 'rn' },
        { name: 'torq-server', version: '1.0.0', private: true },
        { name: 'torq-cli', version: '1.0.0' },
      ],
    })
    expect(facts.packages.map((pack) => pack.name)).toEqual(['torq-cli', 'react-native-torq'])
    expect(facts.reactNativeText).toBe('React Native 0.88 and 0.89')
    expect(facts.expoText).toBe('Expo SDK 58 and 59')
  })

  test('the repository has facts', () => {
    expect(loadSupportFacts().packages.length).toBeGreaterThan(0)
  })
})
