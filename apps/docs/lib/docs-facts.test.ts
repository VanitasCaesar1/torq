import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  describeFinding,
  expandVersionList,
  findE2eCountDrift,
  findNpmNameDrift,
  findPackageCountDrift,
  findSupportDrift,
} from './docs-facts'
import type { Finding } from './docs-facts'
import { parseDockerE2eTotals, parseE2eTotals } from './e2e-results'
import { buildSupportFacts, loadSupportFacts, readManifests } from './support'

// Why this test exists: on 2026-12-21 the website and the READMEs were found stale. Supported versions, the
// end-to-end count and the package list had been typed by hand, and they stopped matching the repository. The site
// now reads those facts from the repository at build time (lib/support.ts, lib/e2e-results.ts, lib/changelog.ts).
// This test covers the text that cannot import code: the READMEs, the MDX docs, AGENTS.md and CONTRIBUTING.md. Each
// check below has its own test and says which source to update. When one fails, change the text to match the
// source, not the source to match the text. The matchers are in docs-facts.ts, with a list of every pattern.

const root = join(process.cwd(), '..', '..')

function walk(dir: string, extension: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path, extension)
    return entry.name.endsWith(extension) ? [path] : []
  })
}

/** The hand-written files, as repo-relative paths. */
function handWrittenFiles(): string[] {
  const packageReadmes = readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, 'packages', entry.name, 'README.md'))
    .filter((path) => {
      try {
        readFileSync(path)
        return true
      } catch {
        return false
      }
    })
  return [
    join(root, 'README.md'),
    ...packageReadmes,
    ...walk(join(root, 'apps', 'docs', 'content', 'docs'), '.mdx'),
    join(root, 'AGENTS.md'),
    join(root, 'CONTRIBUTING.md'),
  ].map((path) => relative(root, path))
}

const files = handWrittenFiles().map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }))
const facts = loadSupportFacts(root)
const results = readFileSync(join(root, 'e2e', 'RESULTS.md'), 'utf8')
const totals = parseE2eTotals(results)
const dockerTotals = parseDockerE2eTotals(results)

function expectNoDrift(findings: Finding[]) {
  expect(findings.map(describeFinding)).toEqual([])
}

describe('the repository text matches the repository facts', () => {
  test('there are hand-written files to check', () => {
    expect(files.map((entry) => entry.file)).toContain('README.md')
    expect(files.length).toBeGreaterThan(10)
  })

  test('end-to-end counts match e2e/RESULTS.md', () => {
    if (totals === undefined) throw new Error('e2e/RESULTS.md has no "## Checks: <passed> of <total> passed" line')
    expectNoDrift(files.flatMap(({ file, text }) => findE2eCountDrift(file, text, totals, dockerTotals)))
  })

  test('React Native, Expo and NitroUI support statements match the peer ranges', () => {
    expectNoDrift(files.flatMap(({ file, text }) => findSupportDrift(file, text, facts)))
  })

  test('package counts match packages/', () => {
    const folders = readdirSync(join(root, 'packages'), { withFileTypes: true }).filter((entry) => entry.isDirectory())
    const counts = { folders: folders.length, published: facts.packages.length }
    expectNoDrift(files.flatMap(({ file, text }) => findPackageCountDrift(file, text, counts)))
  })

  test('npm links name published packages', () => {
    const published = facts.packages.map((pack) => pack.name)
    expectNoDrift(files.flatMap(({ file, text }) => findNpmNameDrift(file, text, published)))
  })
})

describe('the facts', () => {
  test('the peer ranges render as text', () => {
    expect(facts.reactNativeText).toMatch(/^React Native 0\.\d+/)
    expect(facts.expoText).toMatch(/^Expo SDK \d+/)
    expect(facts.nitroUiText).toMatch(/^NitroUI 0\.\d+\.x( and 0\.\d+\.x)?$/)
  })

  test('the published packages leave out the private ones', () => {
    const names = facts.packages.map((pack) => pack.name)
    expect(names[0]).toBe('torq-cli')
    expect(names).not.toContain('torq-server')
    expect(readManifests(root).length).toBeGreaterThan(names.length)
  })
})

// Fixture tests: small texts that must be caught, so the matchers cannot quietly stop matching.
const fixtureFacts = buildSupportFacts({
  reactNativeRange: '>=0.88.0 <0.90.0',
  expoRange: '>=58.0.0 <60.0.0',
  nitroUiRange: '>=0.3.0 <0.4.0',
  manifests: [
    { name: 'torq-cli', version: '1.0.0' },
    { name: 'torq-server', version: '1.0.0', private: true },
  ],
})

describe('drift is caught', () => {
  test('a changed e2e count, in a badge, a sentence and an alt text', () => {
    const text = [
      '![e2e](https://img.shields.io/badge/e2e-311%2F312%20passing-brightgreen)',
      'The harness runs 309 of 310 checks.',
      'alt="End-to-end checks: 300 of 310 passing"',
      'It runs 310 of 310 checks.',
    ].join('\n')
    const findings = findE2eCountDrift('README.md', text, { passed: 310, total: 310 })
    expect(findings.map((finding) => finding.line)).toEqual([1, 2, 3])
    expect(describeFinding(findings[0] as Finding)).toBe(
      'README.md:1: says "e2e-311%2F312", expected 310 of 310. e2e/RESULTS.md is the source (its Workers "## Checks:" line); fix this text, and never edit RESULTS.md by hand.',
    )
  })

  test('a bare count, a three-digit pair only, and the Docker total on a Docker line', () => {
    const text = [
      'End-to-end: 306/306 passing',
      'The harness passes 306/306.',
      'Two failing: 2 of 3 checks in this section, and page 15/20.',
      'The Docker target: 308 of 308 checks, and 290/290 passing under Docker.',
      'It runs 310/310 checks.',
      'See 2026/12 notes.',
    ].join('\n')
    const findings = findE2eCountDrift('README.md', text, { passed: 310, total: 310 }, { passed: 308, total: 308 })
    expect(findings.map((finding) => [finding.line, finding.found, finding.expected])).toEqual([
      [1, '306/306', '310 of 310'],
      [2, '306/306', '310 of 310'],
      [4, '290/290', '308 of 308'],
    ])
  })

  test('single-version claims, open-ended claims, an em dash and bold marks', () => {
    const text = [
      'It needs an Expo SDK 57 app.',
      'Works with Expo SDK 57 or later.',
      'Requires React Native 0.87 or later.',
      'Works with React Native 0.87+.',
      'React Native **0.87 and 0.88**',
      'React Native 0.87—0.88',
      'React Native `0.88` and `0.89`, an Expo SDK 58 app, a React Native 0.88 app.',
    ].join('\n')
    const findings = findSupportDrift('doc.md', text, fixtureFacts)
    expect(findings.map((finding) => [finding.line, finding.found])).toEqual([
      [1, 'Expo SDK 57 app'],
      [2, 'Expo SDK 57 or later'],
      [3, 'React Native 0.87 or later'],
      [4, 'React Native 0.87+'],
      [5, 'React Native 0.87 and 0.88'],
      [6, 'React Native 0.87—0.88'],
    ])
  })

  test('a stale React Native or Expo list, with wrapped lines and ranges', () => {
    const text = [
      'It supports React Native 0.88 and 0.89, and Expo SDK 58 and 59.',
      'It supports React Native 0.87 and 0.88.',
      'Needs Expo SDK 58 or 59 app.',
      'Works on React Native 0.88–0.90 and',
      'Expo 57, 58 and 59.',
      'React Native 0.88\nand 0.90.',
      'bun run smoke:pack -- --rn 0.87 for the oldest supported version, `--expo 58|59|60`',
      'Torq supports 0.88 and 0.89.',
      'other than 0.88, 0.89 and 0.90',
      'add `--rn 0.87` for the oldest supported React Native',
    ].join('\n')
    const findings = findSupportDrift('doc.md', text, fixtureFacts)
    expect(findings.map((finding) => [finding.line, finding.found])).toEqual([
      [2, 'React Native 0.87 and 0.88'],
      [4, 'React Native 0.88–0.90'],
      [5, 'Expo 57, 58 and 59'],
      [6, 'React Native 0.88 and 0.90'],
      [8, '--rn 0.87 for the oldest supported'],
      [8, '--expo 58|59|60'],
      [10, 'other than 0.88, 0.89 and 0.90'],
      [11, '--rn 0.87 for the oldest supported'],
    ])
    expect(describeFinding(findings[0] as Finding)).toBe(
      'doc.md:2: says "React Native 0.87 and 0.88", expected React Native 0.88 and 0.89. packages/react-native-torq/package.json peerDependencies is the source; fix this text, or change the range.',
    )
  })

  test('single versions and the ignore marker are left alone', () => {
    const text = [
      'On 19 December 2026, Expo 58 store builds went out; NitroUI 0.7.0 adds notifications.',
      '<!-- docs-facts: ignore -->',
      'It used to support React Native 0.86 and 0.87.',
      'Expo 56 and 57 are history. docs-facts: ignore',
    ].join('\n')
    expect(findSupportDrift('doc.md', text, fixtureFacts)).toEqual([])
  })

  test('a NitroUI minor that is not the supported one', () => {
    const findings = findSupportDrift(
      'doc.md',
      'A NitroUI 0.4.x app. A NitroUI 0.3 app. A NitroUI 0.2 app.',
      fixtureFacts,
    )
    expect(findings.map((finding) => finding.found)).toEqual(['NitroUI 0.4.x', 'NitroUI 0.2 app'])
  })

  test('with two NitroUI lines, either one is fine and any other minor is not', () => {
    const twoLines = buildSupportFacts({
      reactNativeRange: '>=0.88.0 <0.90.0',
      expoRange: '>=58.0.0 <60.0.0',
      nitroUiRange: '>=0.3.0 <0.4.0 || >=0.7.0 <0.8.0',
      manifests: [],
    })
    const findings = findSupportDrift(
      'doc.md',
      'A NitroUI 0.3.x app. A NitroUI 0.7 app. A NitroUI 0.5.x app.',
      twoLines,
    )
    expect(findings.map((finding) => finding.found)).toEqual(['NitroUI 0.5.x'])
  })

  test('a package count that is not the folders or the published packages', () => {
    const counts = { folders: 8, published: 3 }
    const text =
      'Seven packages, one repo:\n\nThe owner publishes all four packages to npm.\nEight packages, one repo.\nBoth packages.'
    const findings = findPackageCountDrift('README.md', text, counts)
    expect(findings.map((finding) => [finding.line, finding.found, finding.expected])).toEqual([
      [1, 'Seven packages', '8'],
      [3, 'four packages', '3'],
    ])
  })

  test('an npm link or badge for a package that is not published', () => {
    const text =
      '[a](https://www.npmjs.com/package/torq-cli) [b](https://www.npmjs.com/package/torq-server)\n![](https://img.shields.io/npm/v/torq-nope?label=x)'
    const findings = findNpmNameDrift('README.md', text, ['torq-cli'])
    expect(findings.map((finding) => [finding.line, finding.found])).toEqual([
      [1, 'torq-server'],
      [2, 'torq-nope'],
    ])
  })
})

describe('expandVersionList', () => {
  test('lists, and spans for a dash or "to"', () => {
    expect(expandVersionList('0.88 and 0.89')).toEqual(['0.88', '0.89'])
    expect(expandVersionList('0.88–0.90')).toEqual(['0.88', '0.89', '0.90'])
    expect(expandVersionList('58 to 60')).toEqual(['58', '59', '60'])
    expect(expandVersionList('58, 59 or 60')).toEqual(['58', '59', '60'])
  })
})
