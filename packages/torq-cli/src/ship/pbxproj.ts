// Edits one target's Release build settings in a `project.pbxproj` (docs/designs/ship.md, D9). The file is an old-style
// property list. This reads it as text: it finds the target, its configuration list and the Release configuration, and
// changes only lines inside that configuration's `buildSettings`, so every other byte stays as Xcode wrote it.
import { CliError } from '../errors'

const BAD = 'project.pbxproj is not in a form Torq can edit'

/** The index of the `}` that closes the `{` at `open`. Quoted strings and comments are skipped. */
function closeOf(text: string, open: number): number {
  let depth = 0
  for (let at = open; at < text.length; at++) {
    const char = text[at]
    if (char === '"') {
      for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === '\\') at++
    } else if (char === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2)
      if (end < 0) break
      at = end + 1
    } else if (char === '/' && text[at + 1] === '/') {
      const end = text.indexOf('\n', at)
      if (end < 0) break
      at = end
    } else if (char === '{') depth++
    else if (char === '}' && --depth === 0) return at
  }
  throw new CliError(BAD)
}

/** The `{` and `}` indexes of the object `id = { ... }`. */
function objectBlock(text: string, id: string): [number, number] {
  const match = new RegExp(`^[ \\t]*${id}[ \\t]*(?:/\\*[^\\n]*?\\*/)?[ \\t]*=[ \\t]*\\{`, 'm').exec(text)
  if (match === null) throw new CliError(BAD)
  const open = match.index + match[0].length - 1
  return [open, closeOf(text, open)]
}

const unquote = (value: string): string => value.replace(/^"(.*)"$/, '$1')

/** The `buildSettings` block of the Release configuration of the native target named `target`: its `{` and `}`. */
function releaseSettings(text: string, target: string): [number, number] {
  const missing = new CliError(`the Xcode project has no Release configuration for the target ${target}`)
  for (const found of text.matchAll(
    /^[ \t]*(\w+)[ \t]*(?:\/\*[^\n]*?\*\/)?[ \t]*=[ \t]*\{\s*isa = PBXNativeTarget;/gm,
  )) {
    const [open, close] = objectBlock(text, found[1] as string)
    const body = text.slice(open, close + 1)
    if (unquote(/^\s*name = ([^;]+);/m.exec(body)?.[1]?.trim() ?? '') !== target) continue
    const list = /buildConfigurationList = (\w+)/.exec(body)?.[1]
    if (list === undefined) throw missing
    const [listOpen, listClose] = objectBlock(text, list)
    const ids = [...text.slice(listOpen, listClose).matchAll(/\b([0-9A-Fa-f]{24})\b/g)].map(
      (match) => match[1] as string,
    )
    for (const id of ids) {
      const [configOpen, configClose] = objectBlock(text, id)
      const settings = /buildSettings = \{/.exec(text.slice(configOpen, configClose))
      if (settings === null) continue
      const settingsOpen = configOpen + settings.index + settings[0].length - 1
      const settingsClose = closeOf(text, settingsOpen)
      // `name = Release;` follows the settings.
      if (unquote(/\bname = ([^;]+);/.exec(text.slice(settingsClose, configClose))?.[1]?.trim() ?? '') === 'Release')
        return [settingsOpen, settingsClose]
    }
    throw missing
  }
  throw new CliError(`the Xcode project has no native target named ${target}`)
}

/** A value as the file writes it: bare when it is a plain word, otherwise quoted. */
const value = (text: string): string => (/^[A-Za-z0-9_./]+$/.test(text) ? text : JSON.stringify(text))

/** A whole line that sets `name`, or a condition of it such as `"CODE_SIGN_IDENTITY[sdk=iphoneos*]"`. */
const settingLine = (name: string): RegExp =>
  new RegExp(
    `^[ \\t]*"?${name}(?:\\[[^\\]\\n]*\\])?"?[ \\t]*=[ \\t]*(?:"(?:[^"\\\\\\n]|\\\\.)*"|[^;\\n]*);[ \\t]*\\n`,
    'gm',
  )

/**
 * Sets each of `settings` in the target's Release configuration, and removes the conditional forms of each (a setting
 * for one SDK beats the plain one) and every name in `remove`.
 */
export function setReleaseSettings(
  text: string,
  target: string,
  settings: Record<string, string>,
  remove: readonly string[] = [],
): string {
  const [open, close] = releaseSettings(text, target)
  let body = text.slice(open + 1, close)
  for (const name of [...Object.keys(settings), ...remove]) body = body.replace(settingLine(name), '')
  // The body ends with the closing brace's indentation: new lines go before it.
  const at = body.lastIndexOf('\n') + 1
  const lines = Object.entries(settings)
    .map(([name, setting]) => `\t\t\t\t${name} = ${value(setting)};\n`)
    .join('')
  body = at === 0 ? `\n${lines}\t\t\t` : body.slice(0, at) + lines + body.slice(at)
  return text.slice(0, open + 1) + body + text.slice(close)
}
