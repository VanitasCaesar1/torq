import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repositoryUrl } from './site'

// The changelog page and the hero's "what's new" link both read the repository's CHANGELOG.md at build time, so a
// release that updates the file updates the site on its next deploy. The format is Keep a Changelog: `## Unreleased`
// or `## <version> - <date>`, then `### Added|Changed|Fixed|Internal`, then `- ` items that end with `(#<pull request>)`.

/** A run of an item's text: plain, inline `code`. */
export type Inline = { kind: 'text'; text: string } | { kind: 'code'; text: string }

export interface ChangelogItem {
  parts: Inline[]
  /** The pull request the item ends with, when it names one. */
  pull?: { number: number; url: string }
}

export interface ChangelogSection {
  /** The `###` title, such as `Added`. */
  title: string
  items: ChangelogItem[]
}

export interface ChangelogRelease {
  /** The anchor id: `v0-2-1` for 0.2.1, `unreleased` for the section not yet released. */
  id: string
  /** Null for Unreleased. */
  version: string | null
  /** `YYYY-MM-DD`, null for Unreleased. */
  date: string | null
  sections: ChangelogSection[]
}

/** The anchor id for a version: dots turn to dashes so the id works in a URL fragment and a CSS selector. */
export function versionId(version: string): string {
  return `v${version.replaceAll('.', '-')}`
}

/** Splits text on backtick pairs into plain and code runs. An unpaired backtick stays plain text. */
export function parseInline(text: string): Inline[] {
  const parts: Inline[] = []
  const pattern = /`([^`]+)`/g
  let last = 0
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parts.push({ kind: 'text', text: text.slice(last, match.index) })
    parts.push({ kind: 'code', text: match[1] ?? '' })
    last = match.index + match[0].length
  }
  if (last < text.length) parts.push({ kind: 'text', text: text.slice(last) })
  return parts
}

export function pullUrl(number: number): string {
  return `${repositoryUrl}/pull/${number}`
}

/** One item's text, with a trailing `(#87)` taken out as its pull request. */
export function parseItem(text: string): ChangelogItem {
  const match = /\s*\(#(\d+)\)\s*$/.exec(text)
  if (match === null) return { parts: parseInline(text.trim()) }
  const number = Number(match[1])
  return { parts: parseInline(text.slice(0, match.index).trim()), pull: { number, url: pullUrl(number) } }
}

const releaseHeading = /^##\s+(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\s+-\s+(\d{4}-\d{2}-\d{2})\s*$/
const unreleasedHeading = /^##\s+Unreleased\s*$/i

/**
 * The releases in the order the file lists them, newest first. A section without items is dropped, and so is an
 * Unreleased with no items at all, so the page shows Unreleased only while there is something to show.
 */
export function parseChangelog(markdown: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = []
  let release: ChangelogRelease | undefined
  let section: ChangelogSection | undefined
  // The text of the item being read: a bullet may wrap onto indented lines.
  let item: string | undefined

  const endItem = () => {
    if (item !== undefined && section !== undefined) section.items.push(parseItem(item))
    item = undefined
  }

  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      endItem()
      section = undefined
      const released = releaseHeading.exec(line)
      if (released !== null) {
        const version = released[1] ?? ''
        release = { id: versionId(version), version, date: released[2] ?? null, sections: [] }
        releases.push(release)
      } else if (unreleasedHeading.test(line)) {
        release = { id: 'unreleased', version: null, date: null, sections: [] }
        releases.push(release)
      } else {
        // A heading this parser does not know ends the release before it.
        release = undefined
      }
    } else if (line.startsWith('### ')) {
      endItem()
      section = release === undefined ? undefined : { title: line.slice(4).trim(), items: [] }
      if (section !== undefined) release?.sections.push(section)
    } else if (line.startsWith('- ')) {
      endItem()
      item = line.slice(2)
    } else if (item !== undefined && /^\s+\S/.test(line)) {
      item = `${item} ${line.trim()}`
    } else {
      endItem()
    }
  }
  endItem()

  return releases
    .map((entry) => ({ ...entry, sections: entry.sections.filter((entrySection) => entrySection.items.length > 0) }))
    .filter((entry) => entry.version !== null || entry.sections.length > 0)
}

/** The sections in reading order: Internal, which users of the packages do not see, comes last. */
export function orderedSections(release: ChangelogRelease): ChangelogSection[] {
  const internal = (section: ChangelogSection) => section.title === 'Internal'
  return [...release.sections.filter((entry) => !internal(entry)), ...release.sections.filter(internal)]
}

/** The newest release that has a version, skipping Unreleased. */
export function latestRelease(releases: ChangelogRelease[]): (ChangelogRelease & { version: string }) | undefined {
  for (const release of releases) if (release.version !== null) return { ...release, version: release.version }
  return undefined
}

/**
 * The repository's CHANGELOG.md, parsed. Next runs the build from apps/docs, and the file is two folders up.
 * The site is a static export, so this runs once per build.
 */
export function loadChangelog(): ChangelogRelease[] {
  return parseChangelog(readFileSync(join(process.cwd(), '..', '..', 'CHANGELOG.md'), 'utf8'))
}
