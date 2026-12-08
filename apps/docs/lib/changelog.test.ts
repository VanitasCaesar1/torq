import { describe, expect, test } from 'bun:test'
import { latestRelease, loadChangelog, orderedSections, parseChangelog, parseInline, versionId } from './changelog'

const sample = `# Changelog

Intro text that is not a release.

## Unreleased

### Changed

- Console: a thing with \`torq inbox --json\` in it (#89)

## 0.2.1 - 2026-12-09

### Added

- A first item (#10)
- A second item that wraps onto
  an indented line (#11)

### Internal

- Quiet work (#12)

### Fixed

- Something with no pull request number

## 0.1.0 - 2026-12-04

### Added

- The first release (#1)
`

describe('parseChangelog', () => {
  test('reads versions and dates in file order, with their anchor ids', () => {
    const releases = parseChangelog(sample)
    expect(releases.map((release) => [release.id, release.version, release.date])).toEqual([
      ['unreleased', null, null],
      ['v0-2-1', '0.2.1', '2026-12-09'],
      ['v0-1-0', '0.1.0', '2026-12-04'],
    ])
  })

  test('reads each release into its subsections and items', () => {
    const [, release] = parseChangelog(sample)
    expect(release?.sections.map((section) => [section.title, section.items.length])).toEqual([
      ['Added', 2],
      ['Internal', 1],
      ['Fixed', 1],
    ])
  })

  test('joins a bullet that wraps onto indented lines', () => {
    const added = parseChangelog(sample)[1]?.sections[0]
    expect(added?.items[1]?.parts).toEqual([{ kind: 'text', text: 'A second item that wraps onto an indented line' }])
  })

  test('splits inline code from text', () => {
    const [unreleased] = parseChangelog(sample)
    expect(unreleased?.sections[0]?.items[0]?.parts).toEqual([
      { kind: 'text', text: 'Console: a thing with ' },
      { kind: 'code', text: 'torq inbox --json' },
      { kind: 'text', text: ' in it' },
    ])
    expect(parseInline('a ` b')).toEqual([{ kind: 'text', text: 'a ` b' }])
  })

  test('turns a trailing (#87) into a link to the pull request', () => {
    const [, release] = parseChangelog(sample)
    expect(release?.sections[0]?.items[0]?.pull).toEqual({
      number: 10,
      url: 'https://github.com/VanitasCaesar1/torq/pull/10',
    })
    expect(release?.sections[2]?.items[0]?.pull).toBeUndefined()
  })

  test('leaves out an Unreleased with no items', () => {
    const releases = parseChangelog(
      '## Unreleased\n\n### Changed\n\n## 0.1.0 - 2026-12-04\n\n### Added\n\n- One (#1)\n',
    )
    expect(releases.map((release) => release.version)).toEqual(['0.1.0'])
    expect(parseChangelog('## Unreleased\n')).toEqual([])
  })

  test('drops a subsection that has no items', () => {
    const [release] = parseChangelog('## 0.1.0 - 2026-12-04\n\n### Added\n\n- One (#1)\n\n### Fixed\n\n')
    expect(release?.sections.map((section) => section.title)).toEqual(['Added'])
  })
})

describe('helpers', () => {
  test('versionId swaps dots for dashes', () => {
    expect(versionId('0.2.1')).toBe('v0-2-1')
  })

  test('orderedSections puts Internal last', () => {
    const release = parseChangelog(sample)[1]
    expect(release && orderedSections(release).map((section) => section.title)).toEqual(['Added', 'Fixed', 'Internal'])
  })

  test('latestRelease skips Unreleased', () => {
    expect(latestRelease(parseChangelog(sample))?.version).toBe('0.2.1')
    expect(latestRelease([])).toBeUndefined()
  })
})

describe("the repository's CHANGELOG.md", () => {
  test('parses, newest release first, with items under each section', () => {
    const releases = loadChangelog()
    const dates = releases.flatMap((release) => release.date ?? [])
    expect(dates.length).toBeGreaterThan(0)
    expect(dates).toEqual([...dates].sort().reverse())
    for (const release of releases) expect(release.sections.length).toBeGreaterThan(0)
  })
})
