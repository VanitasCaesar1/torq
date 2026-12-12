import { FRAMEWORKS } from './api'
import type { Framework } from './api'
import { HEX64, SLUG, isRecord } from './guards'

export class ManifestError extends Error {
  override name = 'ManifestError'
}

export type Platform = 'ios' | 'android'

export interface Manifest {
  v: 1
  id: string
  keyId: string
  appId: string
  platform: Platform
  channel: string
  frameworkId: string
  /** Left out for `nitro-ui`, so a NitroUI manifest's bytes are the same as before the field existed. */
  framework?: Exclude<Framework, 'nitro-ui'>
  bundle: { sha256: string; size: number }
  /** The release's asset list, a stored object (update-assets.md, section 1). Left out when the release lists no assets. */
  assets?: { sha256: string; size: number }
  requires: { classes: string[]; images: string[]; fonts: string[] }
  createdAt: string
  message?: string
  /** Only ever `true`, and left out otherwise, so a manifest without it has the bytes it always had. */
  critical?: true
}

const encoder = new TextEncoder()

/**
 * Canonical JSON: keys sorted at every level, no whitespace, `undefined`
 * values left out. Arrays keep their order.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value)
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number')
      return JSON.stringify(value)
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`
      }
      const record = value as Record<string, unknown>
      const parts: string[] = []
      for (const key of Object.keys(record).sort()) {
        const item = record[key]
        if (item === undefined) continue
        parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`)
      }
      return `{${parts.join(',')}}`
    }
    default:
      throw new TypeError(`canonicalJson: unsupported value of type ${typeof value}`)
  }
}

/** The exact string that gets signed: canonical JSON with an empty `message` and a `nitro-ui` framework left out. */
export function canonicalManifest(manifest: Manifest): string {
  const { message, framework, ...rest } = manifest
  const kept = framework && (framework as string) !== 'nitro-ui' ? { ...rest, framework } : rest
  return canonicalJson(message ? { ...kept, message } : kept)
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const KEY_ID = /^[0-9a-f]{8}$/
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
const CLASS_KEY = /^[^\s"']{1,128}$/
const MAX_MESSAGE = 200

function checkKeys(obj: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new ManifestError(`${where}: unknown field "${key}"`)
  }
}

function stringField(obj: Record<string, unknown>, key: string, pattern: RegExp, where: string): string {
  const value = obj[key]
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ManifestError(`${where}${key} is missing or invalid`)
  }
  return value
}

function stringList(value: unknown, key: string, pattern: RegExp): void {
  if (!Array.isArray(value)) throw new ManifestError(`requires.${key} must be an array`)
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !pattern.test(item)) {
      throw new ManifestError(`requires.${key} has an invalid entry`)
    }
    if (seen.has(item)) throw new ManifestError(`requires.${key} has a duplicate entry`)
    seen.add(item)
  }
}

/** Checks a `{ sha256, size }` reference to a stored file, such as `bundle` or `assets`. */
function fileRef(value: unknown, name: string): void {
  if (!isRecord(value)) throw new ManifestError(`${name} must be an object`)
  checkKeys(value, ['sha256', 'size'], name)
  stringField(value, 'sha256', HEX64, `${name}.`)
  const size = value.size
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new ManifestError(`${name}.size must be a positive integer`)
  }
}

/** Parses and validates a manifest string against the rules in "Bundle format". */
export function parseManifest(text: string): Manifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new ManifestError('manifest is not valid JSON')
  }
  if (!isRecord(raw)) throw new ManifestError('manifest must be an object')
  checkKeys(
    raw,
    [
      'v',
      'id',
      'keyId',
      'appId',
      'platform',
      'channel',
      'frameworkId',
      'framework',
      'bundle',
      'assets',
      'requires',
      'createdAt',
      'message',
      'critical',
    ],
    'manifest',
  )
  if (raw.v !== 1) throw new ManifestError('v must be 1')
  stringField(raw, 'id', UUID_V7, '')
  stringField(raw, 'keyId', KEY_ID, '')
  stringField(raw, 'appId', SLUG, '')
  if (raw.platform !== 'ios' && raw.platform !== 'android') {
    throw new ManifestError('platform must be "ios" or "android"')
  }
  stringField(raw, 'channel', SLUG, '')
  stringField(raw, 'frameworkId', HEX64, '')
  if (raw.framework !== undefined) {
    if (raw.framework === 'nitro-ui') throw new ManifestError('framework "nitro-ui" must be left out')
    if (!FRAMEWORKS.includes(raw.framework as Framework)) {
      throw new ManifestError(`framework must be one of ${FRAMEWORKS.join(', ')}`)
    }
  }

  fileRef(raw.bundle, 'bundle')
  if (raw.assets !== undefined) fileRef(raw.assets, 'assets')

  const requires = raw.requires
  if (!isRecord(requires)) throw new ManifestError('requires must be an object')
  checkKeys(requires, ['classes', 'images', 'fonts'], 'requires')
  stringList(requires.classes, 'classes', CLASS_KEY)
  stringList(requires.images, 'images', /^nitro_(?:image|webp)_[0-9a-f]{64}$/)
  stringList(requires.fonts, 'fonts', /^nitro_font_[0-9a-f]{64}$/)

  const createdAt = stringField(raw, 'createdAt', ISO_UTC, '')
  if (Number.isNaN(Date.parse(createdAt))) throw new ManifestError('createdAt is not a valid date')

  const message = raw.message
  if (message !== undefined && (typeof message !== 'string' || message.length === 0 || message.length > MAX_MESSAGE)) {
    throw new ManifestError(`message must be 1 to ${MAX_MESSAGE} characters when present`)
  }
  if (raw.critical !== undefined && raw.critical !== true) throw new ManifestError('critical must be true when present')
  // Every field is checked and no unknown one is allowed (above), so the parsed object is the manifest.
  return raw as unknown as Manifest
}
