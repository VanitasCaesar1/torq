// A reader for property lists: the binary format (`bplist00`) and the XML format. Info.plist inside a build is either.
//
// Written for Torq from the file format. It follows the approach of hot-updater's
// `packages/protocol/src/nativeArtifact/plist.ts` at 332f131 (MIT, https://github.com/gronxb/hot-updater, Copyright (c)
// 2025 gronxb); no code was copied. What Torq adds: bounds checks on every read, a depth limit, dictionaries without a
// prototype, and a parser for the XML format that needs no dependency.

import { CliError } from '../errors'

export type PlistValue = string | number | boolean | Date | Uint8Array | PlistValue[] | PlistDict | null
export interface PlistDict {
  [key: string]: PlistValue
}

const MAX_DEPTH = 64
/** The most values one binary list may expand to. Dictionaries can share children, so depth alone is not a bound. */
const MAX_VALUES = 1_000_000
const MAGIC = 'bplist00'

function bad(why: string): CliError {
  return new CliError(`Info.plist cannot be read (${why}); build the app again`)
}

/** Reads a property list in either format and returns its top-level dictionary. */
export function parsePlist(bytes: Uint8Array): PlistDict {
  const isBinary = bytes.length >= 8 && new TextDecoder('windows-1252').decode(bytes.subarray(0, 8)) === MAGIC
  const value = isBinary ? parseBinary(bytes) : parseXml(new TextDecoder().decode(bytes))
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value instanceof Date ||
    value instanceof Uint8Array
  ) {
    throw bad('the top level is not a dictionary')
  }
  return value
}

const dict = (): PlistDict => Object.create(null) as PlistDict

// Binary format.

function parseBinary(bytes: Uint8Array): PlistValue {
  if (bytes.length < 8 + 32) throw bad('too short')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const trailer = bytes.length - 32
  const offsetSize = view.getUint8(trailer + 6)
  const refSize = view.getUint8(trailer + 7)
  const objectCount = number(view.getBigUint64(trailer + 8))
  const top = number(view.getBigUint64(trailer + 16))
  const tableAt = number(view.getBigUint64(trailer + 24))
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8) throw bad('a size in the trailer is wrong')
  if (top >= objectCount || tableAt + objectCount * offsetSize > trailer) throw bad('the offset table is past the end')

  const uint = (at: number, size: number): number => {
    if (at < 0 || at + size > bytes.length) throw bad('a value is past the end')
    let n = 0n
    for (let i = 0; i < size; i++) n = (n << 8n) | BigInt(view.getUint8(at + i))
    return number(n)
  }
  const objectAt = (index: number): number => {
    if (index >= objectCount) throw bad('a reference is out of range')
    const at = uint(tableAt + index * offsetSize, offsetSize)
    if (at < 8 || at >= trailer) throw bad('an offset is out of range')
    return at
  }
  /** The length of a data, string, array or dictionary object: the low nibble, or an integer object after it. */
  const length = (at: number, nibble: number): { length: number; start: number } => {
    if (nibble !== 0xf) return { length: nibble, start: at + 1 }
    const marker = view.getUint8(at + 1)
    if (marker >> 4 !== 1) throw bad('a length is not an integer')
    const size = 1 << (marker & 0xf)
    return { length: uint(at + 2, size), start: at + 2 + size }
  }

  let values = 0
  const read = (index: number, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw bad('it nests too deeply')
    if (++values > MAX_VALUES) throw bad('it holds too many values')
    const at = objectAt(index)
    const marker = view.getUint8(at)
    const high = marker >> 4
    const low = marker & 0xf
    switch (high) {
      case 0x0:
        if (marker === 0x00) return null
        if (marker === 0x08) return false
        if (marker === 0x09) return true
        throw bad('an unknown value type')
      case 0x1: {
        const size = 1 << low
        if (size > 8) throw bad('an integer is too wide')
        if (size === 8) return number(BigInt.asIntN(64, BigInt(`0x${hex(bytes.subarray(at + 1, at + 9))}`)))
        return uint(at + 1, size)
      }
      case 0x2:
        if (low === 2) return view.getFloat32(at + 1)
        if (low === 3) return view.getFloat64(at + 1)
        throw bad('a real number has an odd size')
      case 0x3:
        // Seconds since 2001-01-01.
        return new Date(Date.UTC(2001, 0, 1) + view.getFloat64(at + 1) * 1000)
      case 0x4: {
        const { length: n, start } = length(at, low)
        if (start + n > trailer) throw bad('data is past the end')
        return bytes.slice(start, start + n)
      }
      case 0x5: {
        const { length: n, start } = length(at, low)
        if (start + n > trailer) throw bad('a string is past the end')
        return new TextDecoder('windows-1252').decode(bytes.subarray(start, start + n))
      }
      case 0x6: {
        const { length: n, start } = length(at, low)
        if (start + n * 2 > trailer) throw bad('a string is past the end')
        let text = ''
        for (let i = 0; i < n; i++) text += String.fromCharCode(view.getUint16(start + i * 2))
        return text
      }
      case 0xa: {
        const { length: n, start } = length(at, low)
        if (start + n * refSize > trailer) throw bad('an array is past the end')
        const items: PlistValue[] = []
        for (let i = 0; i < n; i++) items.push(read(uint(start + i * refSize, refSize), depth + 1))
        return items
      }
      case 0xd: {
        const { length: n, start } = length(at, low)
        if (start + n * refSize * 2 > trailer) throw bad('a dictionary is past the end')
        const out = dict()
        for (let i = 0; i < n; i++) {
          const key = read(uint(start + i * refSize, refSize), depth + 1)
          if (typeof key !== 'string') throw bad('a key is not a string')
          out[key] = read(uint(start + (n + i) * refSize, refSize), depth + 1)
        }
        return out
      }
      default:
        throw bad('an unknown value type')
    }
  }
  return read(top, 0)
}

function number(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
    throw bad('a number is too large')
  return Number(value)
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

// XML format.

const TOKEN =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?[^>]*>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z][\w-]*)(?:\s[^>]*?)?(\/?)>|([^<]+)/g

interface Token {
  kind: 'open' | 'close' | 'empty' | 'text'
  name: string
  text: string
}

function tokenize(xml: string): Token[] {
  const tokens: Token[] = []
  for (const match of xml.matchAll(TOKEN)) {
    const [whole, cdata, closing, name, selfClosing, text] = match
    if (cdata !== undefined) tokens.push({ kind: 'text', name: '', text: cdata })
    else if (name) tokens.push({ kind: selfClosing ? 'empty' : closing ? 'close' : 'open', name, text: '' })
    else if (text !== undefined) tokens.push({ kind: 'text', name: '', text: decodeEntities(text) })
    else if (!whole.startsWith('<!') && !whole.startsWith('<?')) throw bad('an unreadable tag')
  }
  return tokens
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16))
    if (entity.startsWith('#')) return String.fromCodePoint(parseInt(entity.slice(1), 10))
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity] as string
  })
}

function parseXml(xml: string): PlistValue {
  const tokens = tokenize(xml)
  let at = 0
  const next = (): Token => {
    const token = tokens[at++]
    if (!token) throw bad('it ends early')
    return token
  }
  /** Text up to the closing tag of `name`. */
  const textOf = (name: string): string => {
    let text = ''
    for (;;) {
      const token = next()
      if (token.kind === 'text') text += token.text
      else if (token.kind === 'close' && token.name === name) return text
      else throw bad(`unexpected tag inside ${name}`)
    }
  }
  const skipSpace = () => {
    while (tokens[at]?.kind === 'text' && !tokens[at]!.text.trim()) at++
  }
  const value = (depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw bad('it nests too deeply')
    skipSpace()
    const token = next()
    if (token.kind === 'empty') {
      if (token.name === 'true') return true
      if (token.name === 'false') return false
      if (token.name === 'string' || token.name === 'data') return token.name === 'string' ? '' : new Uint8Array(0)
      if (token.name === 'array') return []
      if (token.name === 'dict') return dict()
      throw bad(`unexpected tag ${token.name}`)
    }
    if (token.kind !== 'open') throw bad('a value was expected')
    switch (token.name) {
      case 'string':
        return textOf('string')
      case 'integer': {
        const text = textOf('integer').trim()
        if (!/^[-+]?\d+$/.test(text)) throw bad('an integer is not a number')
        return number(BigInt(text))
      }
      case 'real': {
        const n = Number(textOf('real').trim())
        if (Number.isNaN(n)) throw bad('a real is not a number')
        return n
      }
      case 'date': {
        const date = new Date(textOf('date').trim())
        if (Number.isNaN(date.getTime())) throw bad('a date is not a date')
        return date
      }
      case 'data':
        return Uint8Array.from(atob(textOf('data').replace(/\s+/g, '')), (c) => c.charCodeAt(0))
      case 'array': {
        const items: PlistValue[] = []
        for (;;) {
          skipSpace()
          const peek = tokens[at]
          if (peek?.kind === 'close' && peek.name === 'array') {
            at++
            return items
          }
          items.push(value(depth + 1))
        }
      }
      case 'dict': {
        const out = dict()
        for (;;) {
          skipSpace()
          const peek = next()
          if (peek.kind === 'close' && peek.name === 'dict') return out
          if (peek.kind !== 'open' || peek.name !== 'key') throw bad('a key was expected')
          const key = textOf('key')
          out[key] = value(depth + 1)
        }
      }
      default:
        throw bad(`unexpected tag ${token.name}`)
    }
  }
  skipSpace()
  const first = next()
  if (first.kind !== 'open' || first.name !== 'plist') throw bad('it is not a property list')
  const top = value(0)
  skipSpace()
  const last = next()
  if (last.kind !== 'close' || last.name !== 'plist') throw bad('it does not end where expected')
  return top
}
