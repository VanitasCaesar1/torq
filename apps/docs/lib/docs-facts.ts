import type { E2eTotals } from './e2e-results'
import type { SupportFacts } from './support'

// The checks behind docs-facts.test.ts: pure functions from a file's text to the places where it disagrees with the
// repository. They find drift in the hand-written text that cannot import code (the READMEs, the MDX pages,
// AGENTS.md, CONTRIBUTING.md). Add `docs-facts: ignore` to a line, or the line above it, to skip a deliberate mention.
//
// What each check matches (a pattern that is not listed here is not checked):
//   e2e counts:       `e2e-310%2F310` (the README badge), and pairs of three or more digits (so "2 of 3 checks", a product
//                     feature, is left alone): `310 of 310 checks`, `310/310 checks`, `checks: 310 of 310`,
//                     `310 of 310 passed`, and a bare `310/310` on a line that says passing, passed, e2e, end-to-end,
//                     harness or checks. A line that says Docker or `bun dist/bun.js` is held to the Docker target's total.
//   React Native:     `React Native 0.88 and 0.89` (also `or`, commas, `0.88–0.89`, `0.88—0.89`, `0.88 to 0.89`),
//                     `Torq supports 0.88 and 0.89`, `other than 0.88 and 0.89`, `--rn 0.88 for the oldest supported`,
//                     `React Native 0.88 app`, and `React Native 0.88+` or `0.88 or later` (also `and later`, `or newer`)
//   Expo:             `Expo 58 and 59`, `Expo SDK 58 or 59` (same joiners), `Expo SDK 58 app`, `Expo SDK 58+` or
//                     `58 or later`, and `--expo 58|59`
//   Formatting:       `**` and backticks are ignored, so `React Native **0.88 and 0.89**` is checked too
//   NitroUI:          `NitroUI 0.3.x`, and `NitroUI 0.3 app`
//   package counts:   `Eight packages, one repo` against the folders in packages/, and `all three packages` on a line that
//                     says npm or publish against the packages that are not private
//   npm names:        `npmjs.com/package/<name>` and `img.shields.io/npm/v/<name>` must name a published package
// A single version (`Expo 58 store builds`, `NitroUI 0.7.0`) is a history or a measurement, not a support claim, so
// none of the patterns match it, except `<framework> N app` and `N or later`, which say what an app needs. A history
// sentence that names versions ("dropped React Native 0.86 and 0.87") looks like a claim: mark it with the ignore
// marker. In MDX write `{/* docs-facts: ignore */}` (an HTML comment breaks the MDX build); in Markdown write
// `<!-- docs-facts: ignore -->`. CHANGELOG.md is not scanned.

export interface Finding {
  file: string
  line: number
  /** The text that disagrees. */
  found: string
  /** What the repository says. */
  expected: string
  /** Where to change it, and which side is the source. */
  fix: string
}

/** The one-line failure text for a finding, naming file:line, what the text says and what it should say. */
export function describeFinding(finding: Finding): string {
  return `${finding.file}:${finding.line}: says "${finding.found}", expected ${finding.expected}. ${finding.fix}`
}

interface Hit {
  index: number
  text: string
  groups: string[]
}

function hits(text: string, pattern: RegExp): Hit[] {
  return [...text.matchAll(pattern)].map((match) => ({ index: match.index, text: match[0], groups: match.slice(1) }))
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let at = text.indexOf('\n'); at !== -1 && at < index; at = text.indexOf('\n', at + 1)) line += 1
  return line
}

/** True when the line of `index`, or the line above it, carries `docs-facts: ignore`. */
function ignored(text: string, index: number): boolean {
  const lines = text.split('\n')
  const line = lineOf(text, index)
  return (
    (lines[line - 1] ?? '').includes('docs-facts: ignore') || (lines[line - 2] ?? '').includes('docs-facts: ignore')
  )
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** The same versions, in any order: "0.89 and 0.88" says what "0.88 and 0.89" says. */
function sameList(a: string[], b: string[]): boolean {
  const sorted = (list: string[]) => [...list].sort((x, y) => Number(x) - Number(y))
  return a.length === b.length && sorted(a).every((item, index) => item === sorted(b)[index])
}

// ---- e2e counts ----

// Three digits or more: a count of "2 of 3 checks" is the product's checks feature, and "15/20" is typography.
const e2ePatterns = [
  /e2e-(\d+)%2F(\d+)/g,
  /\b(\d{3,}) of (\d{3,}) (?:end-to-end )?checks\b/gi,
  /\b(\d{3,})\/(\d{3,}) (?:end-to-end )?checks\b/gi,
  /\bchecks: (\d{3,}) (?:of|\/) ?(\d{3,})/gi,
  /\b(\d{3,}) of (\d{3,}) (?:passed|passing)\b/gi,
]
const bareE2ePair = /(?<![\w/.-])(\d{3,})\/(\d{3,})(?![\w/-]|\.\d)/g
const e2eContext = /\b(?:passing|passes|passed|e2e|end-to-end|harness|checks)\b/i
const dockerContext = /docker|bun dist\/bun\.js/i

function lineText(text: string, index: number): string {
  return text.split('\n')[lineOf(text, index) - 1] ?? ''
}

/**
 * Every e2e count that is not the Workers target's passed and total in e2e/RESULTS.md. A line about Docker is held to
 * the Docker target's total when `dockerTotals` is given.
 */
export function findE2eCountDrift(file: string, text: string, totals: E2eTotals, dockerTotals?: E2eTotals): Finding[] {
  const findings: Finding[] = []
  const seen: Hit[] = []
  const candidates = [
    ...e2ePatterns.flatMap((pattern) => hits(text, pattern)),
    ...hits(text, bareE2ePair).filter((hit) => e2eContext.test(lineText(text, hit.index))),
  ]
  for (const hit of candidates) {
    // A hit inside an earlier one (the same count, found by two patterns) is the same finding.
    if (seen.some((other) => hit.index < other.index + other.text.length && other.index < hit.index + hit.text.length))
      continue
    if (ignored(text, hit.index)) continue
    seen.push(hit)
    const [passed, total] = hit.groups.map(Number)
    const target = dockerTotals !== undefined && dockerContext.test(lineText(text, hit.index)) ? dockerTotals : totals
    if (passed === target.passed && total === target.total) continue
    findings.push({
      file,
      line: lineOf(text, hit.index),
      found: oneLine(hit.text),
      expected: `${target.passed} of ${target.total}`,
      fix: `e2e/RESULTS.md is the source (its ${target === totals ? 'Workers' : 'Docker target'} "## Checks:" line); fix this text, and never edit RESULTS.md by hand.`,
    })
  }
  return findings.sort((a, b) => a.line - b.line)
}

// ---- React Native, Expo and NitroUI versions ----

const joiner = String.raw`(?:,?\s+(?:and|or)\s+|,\s+|\s+to\s+|–|—|-)`
const rnList = String.raw`React Native\s+(0\.\d+(?:${joiner}0\.\d+)+)`
const rnSupportsList = String.raw`(?:Torq supports|other than)\s+(0\.\d+(?:${joiner}0\.\d+)+)`
const expoList = String.raw`\bExpo(?:\s+SDK)?\s+(\d{2}(?:${joiner}\d{2})+)`

/** The versions a list names. `0.88–0.89` and `58 to 60` span every step between; other joiners list the versions. */
export function expandVersionList(list: string): string[] {
  const parts = list.split(new RegExp(joiner))
  const joiners = [...list.matchAll(new RegExp(joiner, 'g'))].map((match) => match[0])
  const versions: string[] = []
  parts.forEach((part, index) => {
    const before = joiners[index - 1] ?? ''
    if (index > 0 && /to|–|—|-/.test(before)) {
      const from = versions.at(-1) ?? part
      const [fromMajor, fromMinor] = from.split('.').map(Number)
      const [toMajor, toMinor] = part.split('.').map(Number)
      if (part.includes('.')) {
        for (let minor = (fromMinor ?? 0) + 1; minor <= (toMinor ?? 0); minor += 1)
          versions.push(`${fromMajor}.${minor}`)
      } else {
        for (let major = Number(from) + 1; major <= Number(toMajor); major += 1) versions.push(String(major))
      }
    } else {
      versions.push(part)
    }
  })
  return versions
}

/** Every React Native, Expo or NitroUI support statement that disagrees with the peer ranges and the CLI's range. */
export function findSupportDrift(file: string, text: string, facts: SupportFacts): Finding[] {
  // Bold and code marks do not change what a line says. Remove them, so `--rn 0.88` for keeps one space before
  // "for"; no newline is removed, so line numbers stay.
  text = text.replace(/\*\*|`/g, '')
  const findings: Finding[] = []
  const rnFix =
    'packages/react-native-torq/package.json peerDependencies is the source; fix this text, or change the range.'
  const check = (hit: Hit, found: string[], expected: string[], what: string, fix: string) => {
    if (ignored(text, hit.index) || sameList(found, expected)) return
    findings.push({
      file,
      line: lineOf(text, hit.index),
      found: oneLine(hit.text),
      expected: `${what} ${joinExpected(expected)}`,
      fix,
    })
  }

  for (const hit of hits(text, new RegExp(rnList, 'g'))) {
    check(hit, expandVersionList(hit.groups[0] ?? ''), facts.reactNative, 'React Native', rnFix)
  }
  for (const hit of hits(text, new RegExp(rnSupportsList, 'g'))) {
    check(hit, expandVersionList(hit.groups[0] ?? ''), facts.reactNative, 'React Native', rnFix)
  }
  for (const hit of hits(text, /--rn (0\.\d+) for the oldest supported/g)) {
    check(hit, [hit.groups[0] ?? ''], facts.reactNative.slice(0, 1), 'the oldest React Native,', rnFix)
  }
  const expoFix =
    'packages/react-native-torq/package.json peerDependencies is the source; fix this text, or change the range.'
  for (const hit of hits(text, new RegExp(expoList, 'g'))) {
    check(hit, expandVersionList(hit.groups[0] ?? ''), facts.expo, 'Expo SDK', expoFix)
  }
  for (const hit of hits(text, /--expo (\d{2}(?:\|\d{2})+)/g)) {
    check(hit, (hit.groups[0] ?? '').split('|'), facts.expo, 'Expo SDK', expoFix)
  }
  // One version that says what an app needs: "Expo SDK 57 app", "React Native 0.87+", "Expo 57 or later".
  const openEnded = String.raw`(?:\+|\s+(?:or|and)\s+(?:later|newer|above))`
  for (const hit of hits(text, /\bReact Native\s+(0\.\d+) app\b/g)) {
    if (facts.reactNative.includes(hit.groups[0] ?? '')) continue
    check(hit, [hit.groups[0] ?? ''], facts.reactNative, 'React Native', rnFix)
  }
  for (const hit of hits(text, /\bExpo(?:\s+SDK)?\s+(\d{2}) app\b/g)) {
    if (facts.expo.includes(hit.groups[0] ?? '')) continue
    check(hit, [hit.groups[0] ?? ''], facts.expo, 'Expo SDK', expoFix)
  }
  // The supported ranges end below a version, so "or later" is never what the peer range says.
  for (const hit of hits(text, new RegExp(String.raw`\bReact Native\s+(0\.\d+)${openEnded}`, 'g'))) {
    check(hit, [], facts.reactNative, 'React Native', rnFix)
  }
  for (const hit of hits(text, new RegExp(String.raw`\bExpo(?:\s+SDK)?\s+(\d{2})${openEnded}`, 'g'))) {
    check(hit, [], facts.expo, 'Expo SDK', expoFix)
  }
  const nitroFix =
    'NITRO_UI_SUPPORTED_RANGE in packages/torq-cli/src/bundle/resolve.ts is the source; fix this text, or change the range.'
  for (const hit of [...hits(text, /NitroUI (\d+\.\d+)\.x\b/g), ...hits(text, /NitroUI (\d+\.\d+) app\b/g)]) {
    if (facts.nitroUiMinors.includes(hit.groups[0] ?? '')) continue
    check(hit, [hit.groups[0] ?? ''], facts.nitroUiMinors, 'NitroUI', nitroFix)
  }
  return findings.sort((a, b) => a.line - b.line)
}

function joinExpected(versions: string[]): string {
  return versions.length === 1 ? (versions[0] ?? '') : `${versions.slice(0, -1).join(', ')} and ${versions.at(-1)}`
}

// ---- package counts and npm names ----

const numberWords = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
]

/** A "<N> packages" count against the folders in packages/ (a line about the repo) or the published ones (npm, publish). */
export function findPackageCountDrift(
  file: string,
  text: string,
  counts: { folders: number; published: number },
): Finding[] {
  const findings: Finding[] = []
  const pattern = new RegExp(String.raw`(?<![\d.])\b(\d+|${numberWords.join('|')})\s+(?:published\s+)?packages\b`, 'gi')
  for (const hit of hits(text, pattern)) {
    if (ignored(text, hit.index)) continue
    const word = (hit.groups[0] ?? '').toLowerCase()
    const found = numberWords.includes(word) ? numberWords.indexOf(word) : Number(word)
    const lines = text.split('\n')
    const line = lineOf(text, hit.index)
    const context = lines[line - 1] ?? ''
    let expected: number
    let fix: string
    if (/\b(npm|publish\w*)\b/i.test(context)) {
      expected = counts.published
      fix = 'The packages in packages/*/package.json without "private": true are the published ones; fix this text.'
    } else if (/\b(repo|repository|monorepo)\b/i.test(context)) {
      expected = counts.folders
      fix = 'The folders in packages/ are the source; fix this text.'
    } else {
      continue
    }
    if (found === expected) continue
    findings.push({ file, line, found: oneLine(hit.text), expected: String(expected), fix })
  }
  return findings
}

/** Every npm package this text links to or shows a badge for that is not a published package. */
export function findNpmNameDrift(file: string, text: string, published: string[]): Finding[] {
  const findings: Finding[] = []
  const name = String.raw`((?:@[\w.-]+\/)?[\w.-]+)`
  for (const pattern of [
    new RegExp(String.raw`npmjs\.com\/package\/${name}`, 'g'),
    new RegExp(String.raw`shields\.io\/npm\/v\/${name}`, 'g'),
  ]) {
    for (const hit of hits(text, pattern)) {
      const linked = (hit.groups[0] ?? '').replace(/[.]+$/, '')
      if (ignored(text, hit.index) || published.includes(linked)) continue
      findings.push({
        file,
        line: lineOf(text, hit.index),
        found: linked,
        expected: `one of ${published.join(', ')}`,
        fix: 'Only packages without "private": true in packages/*/package.json are on npm; fix the link, or publish the package.',
      })
    }
  }
  return findings
}
