import type { FileHookTransformFunction } from '@expo/fingerprint'

export type Platform = 'ios' | 'android'

const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare']

const PBXPROJ = /(^|\/)ios\/[^/]+\.xcodeproj\/project\.pbxproj$/
const GRADLE = /(^|\/)android\/app\/build\.gradle(\.kts)?$/
const PODFILE_LOCK = /(^|\/)ios\/Podfile\.lock$/
const INFO_PLIST = /(^|\/)ios\/(.*\/)?Info\.plist$/
const MANIFEST = /(^|\/)android\/(.*\/)?AndroidManifest\.xml$/

/** A whole line of the Xcode project: its text and its line break go, so the file reads as if it never had it. */
const XCODE_VERSION_LINE = /^[ \t]*(MARKETING_VERSION|CURRENT_PROJECT_VERSION)[ \t]*=.*\n?/gm
const XCODE_SIGNING_LINE =
  /^[ \t]*"?(DEVELOPMENT_TEAM|CODE_SIGN_[A-Z_]+|PROVISIONING_PROFILE[A-Z_]*)(\[[^\]]*\])?"?[ \t]*=.*\n?/gm
const GRADLE_VERSION_LINE = /^[ \t]*(versionCode|versionName)\b.*\n?/gm
const PLIST_VERSION_KEY =
  /[ \t]*<key>(CFBundleShortVersionString|CFBundleVersion)<\/key>\s*<string>[^<]*<\/string>[ \t]*\n?/g
const TORQ_META_DATA =
  /[ \t]*<meta-data\b(?=[^>]*\bandroid:name="dev\.torq\.[^"]*")[^>]*(\/>|>\s*<\/meta-data>)[ \t]*\n?/g

/** Removes the `Torq` dictionary of an `Info.plist`, counting nested dictionaries. */
function removeTorqDictionary(text: string): string {
  const key = /[ \t]*<key>Torq<\/key>\s*/.exec(text)
  if (!key) return text
  const start = key.index
  let at = key.index + key[0].length
  const empty = /^<dict\s*\/>/.exec(text.slice(at))
  if (empty) at += empty[0].length
  else {
    if (!text.startsWith('<dict>', at)) return text
    let depth = 0
    const tags = /<dict>|<\/dict>/g
    tags.lastIndex = at
    for (let tag = tags.exec(text); tag !== null; tag = tags.exec(text)) {
      depth += tag[0] === '<dict>' ? 1 : -1
      if (depth === 0) {
        at = tag.index + tag[0].length
        break
      }
    }
    if (depth !== 0) return text
  }
  const rest = /^[ \t]*\n?/.exec(text.slice(at))
  return text.slice(0, start) + text.slice(at + (rest ? rest[0].length : 0))
}

/** What one file is hashed as. Null: the file is hashed as it is. */
function transformFile(path: string, text: string): string | null {
  if (PBXPROJ.test(path)) return text.replace(XCODE_VERSION_LINE, '').replace(XCODE_SIGNING_LINE, '')
  if (GRADLE.test(path)) return text.replace(GRADLE_VERSION_LINE, '')
  if (PODFILE_LOCK.test(path)) return text.replace(/^COCOAPODS:.*\n?/m, '')
  if (INFO_PLIST.test(path)) return removeTorqDictionary(text).replace(PLIST_VERSION_KEY, '')
  if (MANIFEST.test(path)) return text.replace(TORQ_META_DATA, '')
  return null
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * The `fileHookTransform` of section 3: it takes out what a store build's machine changes (version and build numbers,
 * signing, the CocoaPods version, Torq's own settings), the other platform's part of the Expo config, and every
 * `package.json` script that is not an install script. `@expo/fingerprint` reads files in 1 KB chunks, so a file is
 * held until its last chunk and handed over whole.
 */
export function makeFileHook(platform: Platform): FileHookTransformFunction {
  const held = new Map<string, Buffer[]>()
  return (source, chunk, isEndOfFile, encoding) => {
    if (source.type === 'contents') {
      const text = chunk === null ? '' : chunk.toString()
      if (source.id === 'expoConfig') {
        const config = parseObject(text)
        if (config === null) return chunk
        delete config[platform === 'ios' ? 'android' : 'ios']
        return JSON.stringify(config)
      }
      if (source.id === 'packageJson:scripts') {
        const scripts = parseObject(text)
        if (scripts === null) return chunk
        const kept: Record<string, unknown> = {}
        for (const name of INSTALL_SCRIPTS) if (scripts[name] !== undefined) kept[name] = scripts[name]
        return JSON.stringify(kept)
      }
      return chunk
    }
    const path = source.filePath
    if (![PBXPROJ, GRADLE, PODFILE_LOCK, INFO_PLIST, MANIFEST].some((pattern) => pattern.test(path))) return chunk
    const parts = held.get(path) ?? []
    if (chunk !== null) parts.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk)
    if (!isEndOfFile) {
      held.set(path, parts)
      return null
    }
    held.delete(path)
    const text = Buffer.concat(parts).toString('utf8')
    return transformFile(path, text) ?? text
  }
}
