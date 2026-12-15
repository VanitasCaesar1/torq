// A reader for `AndroidManifest.xml` in a built app: the binary XML of an .apk and the protobuf `XmlNode` of an .aab.
// Both are turned into one small tree, then read the same way.
//
// Written for Torq from the file format. It follows the approach of hot-updater's
// `packages/protocol/src/nativeArtifact/androidManifest.ts` at 332f131 (MIT, https://github.com/gronxb/hot-updater,
// Copyright (c) 2025 gronxb); no code was copied. What Torq adds: `versionCodeMajor`, the typed value of every
// `<meta-data>` entry (or that it is a resource reference), bounds checks on every read, and the protobuf reader for
// bundles.

import { CliError } from '../errors'

/** The value of an attribute as the build tools stored it. `other` is a float, a color, a dimension and the like. */
export type TypedValue =
  | { type: 'string'; value: string }
  | { type: 'boolean'; value: boolean }
  | { type: 'integer'; value: number }
  | { type: 'reference' }
  | { type: 'other'; kind: string }

export interface AndroidManifest {
  package: string | null
  versionName: string | null
  versionCode: number | null
  versionCodeMajor: number | null
  /** `android:debuggable="true"` on `<application>`: the device sets FLAG_DEBUGGABLE, which turns Torq off. `null` when the value is a reference or another form the reader cannot resolve. */
  debuggable: boolean | null
  /** The `<meta-data>` entries of `<application>`, by name. An entry with no value and no resource is left out. */
  metaData: Record<string, TypedValue>
}

interface Attribute {
  /** The namespace URI, or an empty string. */
  ns: string
  name: string
  value: TypedValue
}

interface XmlElement {
  name: string
  attributes: Attribute[]
  children: XmlElement[]
}

const ANDROID_NS = 'http://schemas.android.com/apk/res/android'
const MAX_DEPTH = 128

function bad(why: string): CliError {
  return new CliError(`AndroidManifest.xml cannot be read (${why}); build the app again`)
}

/** Reads the manifest of an .apk (binary XML). */
export function parseBinaryManifest(bytes: Uint8Array): AndroidManifest {
  return interpret(binaryTree(bytes))
}

/** Reads the manifest of an .aab (a protobuf `XmlNode`). */
export function parseProtoManifest(bytes: Uint8Array): AndroidManifest {
  return interpret(protoTree(bytes))
}

// Reading the tree.

const NAME_IDS: Record<number, string> = {
  0x01010003: 'name',
  0x0101000f: 'debuggable',
  0x01010024: 'value',
  0x01010025: 'resource',
  0x0101021b: 'versionCode',
  0x0101021c: 'versionName',
  0x01010576: 'versionCodeMajor',
}

function interpret(root: XmlElement): AndroidManifest {
  if (root.name !== 'manifest') throw bad('the root element is not <manifest>')
  const attribute = (element: XmlElement, name: string, ns: string): TypedValue | undefined =>
    element.attributes.find((a) => a.name === name && a.ns === ns)?.value
  const text = (value: TypedValue | undefined, what: string): string | null => {
    if (value === undefined) return null
    if (value.type === 'string') return value.value
    throw new CliError(
      `${what} in AndroidManifest.xml is not a plain text, which Torq cannot read the way a device does`,
    )
  }
  const whole = (value: TypedValue | undefined, what: string): number | null => {
    if (value === undefined) return null
    if (value.type === 'integer') return value.value
    if (value.type === 'string' && /^\d+$/.test(value.value)) return Number(value.value)
    throw new CliError(
      `${what} in AndroidManifest.xml is not a whole number, which Torq cannot read the way a device does`,
    )
  }

  const metaData: Record<string, TypedValue> = {}
  for (const application of root.children.filter((c) => c.name === 'application')) {
    for (const meta of application.children.filter((c) => c.name === 'meta-data')) {
      const key = text(attribute(meta, 'name', ANDROID_NS), 'a <meta-data> name')
      if (key === null) continue
      const value = attribute(meta, 'value', ANDROID_NS)
      // `android:resource` makes the entry the resource's id, an integer the reader cannot know.
      const resource = attribute(meta, 'resource', ANDROID_NS)
      if (value !== undefined) metaData[key] = value
      else if (resource !== undefined) metaData[key] = { type: 'reference' }
    }
  }
  // A value that is not a plain boolean (a `@bool/` reference) is unknown: the reader cannot resolve it.
  let debuggable: boolean | null = false
  for (const application of root.children.filter((c) => c.name === 'application')) {
    const value = attribute(application, 'debuggable', ANDROID_NS)
    if (value === undefined) continue
    const known =
      value.type === 'boolean'
        ? value.value
        : value.type === 'string' && (value.value === 'true' || value.value === 'false')
          ? value.value === 'true'
          : null
    if (known === true) {
      debuggable = true
      break
    }
    if (known === null) debuggable = null
  }
  return {
    package: text(attribute(root, 'package', ''), 'the package'),
    versionName: text(attribute(root, 'versionName', ANDROID_NS), 'versionName'),
    versionCode: whole(attribute(root, 'versionCode', ANDROID_NS), 'versionCode'),
    versionCodeMajor: whole(attribute(root, 'versionCodeMajor', ANDROID_NS), 'versionCodeMajor'),
    debuggable,
    metaData,
  }
}

// Binary XML.

const CHUNK_STRINGS = 0x0001
const CHUNK_XML = 0x0003
const CHUNK_START = 0x0102
const CHUNK_END = 0x0103
const CHUNK_MAP = 0x0180
const NO_INDEX = 0xffffffff

function binaryTree(bytes: Uint8Array): XmlElement {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 8 || view.getUint16(0, true) !== CHUNK_XML) throw bad('it is not binary XML')
  const end = Math.min(bytes.length, view.getUint32(4, true))
  let strings: string[] = []
  let ids: number[] = []
  const stack: XmlElement[] = []
  let root: XmlElement | null = null

  let at = view.getUint16(2, true)
  while (at + 8 <= end) {
    const type = view.getUint16(at, true)
    const headerSize = view.getUint16(at + 2, true)
    const size = view.getUint32(at + 4, true)
    if (size < 8 || headerSize < 8 || at + size > end) throw bad('a chunk is cut short')
    if (type === CHUNK_STRINGS) {
      strings = stringPool(view, bytes, at, size)
    } else if (type === CHUNK_MAP) {
      ids = []
      for (let i = at + headerSize; i + 4 <= at + size; i += 4) ids.push(view.getUint32(i, true))
    } else if (type === CHUNK_START) {
      const ext = at + headerSize
      if (headerSize < 16 || ext + 20 > at + size) throw bad('an element is cut short')
      const attributeStart = view.getUint16(ext + 8, true)
      const attributeSize = view.getUint16(ext + 10, true)
      const attributeCount = view.getUint16(ext + 12, true)
      if (attributeSize < 20 || ext + attributeStart + attributeCount * attributeSize > at + size) {
        throw bad('an attribute is cut short')
      }
      const string = (index: number): string => {
        if (index === NO_INDEX) return ''
        const value = strings[index]
        if (value === undefined) throw bad('a string index is out of range')
        return value
      }
      const element: XmlElement = { name: string(view.getUint32(ext + 4, true)), attributes: [], children: [] }
      for (let i = 0; i < attributeCount; i++) {
        const a = ext + attributeStart + i * attributeSize
        const nameIndex = view.getUint32(a + 4, true)
        let name = string(nameIndex)
        // The build tools can leave an attribute's name out of the pool and give its resource id instead.
        if (name === '' && ids[nameIndex] !== undefined) name = NAME_IDS[ids[nameIndex]!] ?? ''
        const raw = view.getUint32(a + 8, true)
        const dataType = view.getUint8(a + 15)
        const data = view.getUint32(a + 16, true)
        let value: TypedValue
        if (dataType === 0x03) value = { type: 'string', value: string(raw !== NO_INDEX ? raw : data) }
        else value = typed(dataType, data)
        element.attributes.push({ ns: string(view.getUint32(a, true)), name, value })
      }
      const parent = stack[stack.length - 1]
      if (parent) parent.children.push(element)
      else if (root) throw bad('it has more than one root element')
      else root = element
      stack.push(element)
      if (stack.length > MAX_DEPTH) throw bad('it nests too deeply')
    } else if (type === CHUNK_END) {
      stack.pop()
    }
    at += size
  }
  if (!root) throw bad('it has no elements')
  return root
}

/** A `Res_value` that is not a string: type 0x01 and 0x02 are references, 0x10 and 0x11 integers, 0x12 a boolean. */
function typed(dataType: number, data: number): TypedValue {
  switch (dataType) {
    case 0x01:
    case 0x02:
      return { type: 'reference' }
    case 0x10:
    case 0x11:
      return { type: 'integer', value: data | 0 }
    case 0x12:
      return { type: 'boolean', value: data !== 0 }
    case 0x04:
      return { type: 'other', kind: 'float' }
    case 0x05:
      return { type: 'other', kind: 'dimension' }
    case 0x06:
      return { type: 'other', kind: 'fraction' }
    default:
      return { type: 'other', kind: dataType >= 0x1c && dataType <= 0x1f ? 'color' : `type ${dataType}` }
  }
}

function stringPool(view: DataView, bytes: Uint8Array, at: number, size: number): string[] {
  const count = view.getUint32(at + 8, true)
  const flags = view.getUint32(at + 16, true)
  const stringsStart = view.getUint32(at + 20, true)
  const utf8 = (flags & 0x100) !== 0
  const offsets = at + view.getUint16(at + 2, true)
  const base = at + stringsStart
  if (offsets + count * 4 > at + size || base > at + size) throw bad('the string pool is cut short')
  const out: string[] = []
  for (let i = 0; i < count; i++) {
    let p = base + view.getUint32(offsets + i * 4, true)
    if (p >= at + size) throw bad('a string is past the end')
    if (utf8) {
      // Two lengths come first: characters, then bytes. Each takes one byte, or two when the high bit is set.
      if (bytes[p++]! & 0x80) p++
      let length = bytes[p++]!
      if (length & 0x80) length = ((length & 0x7f) << 8) | bytes[p++]!
      if (p + length > at + size) throw bad('a string is past the end')
      out.push(new TextDecoder().decode(bytes.subarray(p, p + length)))
    } else {
      let length = view.getUint16(p, true)
      p += 2
      if (length & 0x8000) {
        length = ((length & 0x7fff) << 16) | view.getUint16(p, true)
        p += 2
      }
      if (p + length * 2 > at + size) throw bad('a string is past the end')
      out.push(new TextDecoder('utf-16').decode(bytes.subarray(p, p + length * 2)))
    }
  }
  return out
}

// Protobuf `XmlNode` (aapt2's Resources.proto and Configuration.proto).

interface Field {
  number: number
  /** A varint's value, or a fixed-width value as a number's bits. */
  varint: bigint
  bytes: Uint8Array
}

function* fields(bytes: Uint8Array): Generator<Field> {
  const empty = new Uint8Array(0)
  let at = 0
  const varint = (): bigint => {
    let n = 0n
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[at++]
      if (byte === undefined) throw bad('a protobuf value is cut short')
      n |= BigInt(byte & 0x7f) << shift
      if (!(byte & 0x80)) return n
    }
    throw bad('a protobuf number is too long')
  }
  while (at < bytes.length) {
    const key = Number(varint())
    const number = key >>> 3
    const wire = key & 7
    if (wire === 0) yield { number, varint: varint(), bytes: empty }
    else if (wire === 2) {
      const length = Number(varint())
      if (at + length > bytes.length) throw bad('a protobuf value is cut short')
      yield { number, varint: 0n, bytes: bytes.subarray(at, at + length) }
      at += length
    } else if (wire === 5 || wire === 1) {
      const length = wire === 5 ? 4 : 8
      if (at + length > bytes.length) throw bad('a protobuf value is cut short')
      let n = 0n
      for (let i = length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[at + i]!)
      at += length
      yield { number, varint: n, bytes: empty }
    } else throw bad('a protobuf field has an unknown type')
  }
}

const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

function protoTree(bytes: Uint8Array): XmlElement {
  const root = protoNode(bytes, 0)
  if (!root) throw bad('the root is not an element')
  return root
}

/** An `XmlNode`: an element, or text (which is left out). */
function protoNode(bytes: Uint8Array, depth: number): XmlElement | null {
  if (depth > MAX_DEPTH) throw bad('it nests too deeply')
  for (const field of fields(bytes)) {
    if (field.number !== 1) continue
    const element: XmlElement = { name: '', attributes: [], children: [] }
    for (const part of fields(field.bytes)) {
      if (part.number === 3) element.name = utf8(part.bytes)
      else if (part.number === 4) element.attributes.push(protoAttribute(part.bytes))
      else if (part.number === 5) {
        const child = protoNode(part.bytes, depth + 1)
        if (child) element.children.push(child)
      }
    }
    return element
  }
  return null
}

function protoAttribute(bytes: Uint8Array): Attribute {
  const attribute: Attribute = { ns: '', name: '', value: { type: 'string', value: '' } }
  let compiled: Uint8Array | null = null
  for (const field of fields(bytes)) {
    if (field.number === 1) attribute.ns = utf8(field.bytes)
    else if (field.number === 2) attribute.name = utf8(field.bytes)
    else if (field.number === 3) attribute.value = { type: 'string', value: utf8(field.bytes) }
    else if (field.number === 6) compiled = field.bytes
  }
  // `compiled_item` is set when the build tools understood the value; its type is what the device reads.
  if (compiled) attribute.value = protoItem(compiled, attribute.value)
  return attribute
}

/** An `Item`: a reference, a string, or a `Primitive`. */
function protoItem(bytes: Uint8Array, fallback: TypedValue): TypedValue {
  for (const field of fields(bytes)) {
    if (field.number === 1) return { type: 'reference' }
    if (field.number === 2 || field.number === 3) {
      for (const inner of fields(field.bytes))
        if (inner.number === 1) return { type: 'string', value: utf8(inner.bytes) }
      return { type: 'string', value: '' }
    }
    if (field.number === 7) return protoPrimitive(field.bytes)
    return { type: 'other', kind: `item ${field.number}` }
  }
  return fallback
}

function protoPrimitive(bytes: Uint8Array): TypedValue {
  for (const field of fields(bytes)) {
    switch (field.number) {
      case 6:
        return { type: 'integer', value: Number(BigInt.asIntN(32, field.varint)) }
      case 7:
        return { type: 'integer', value: Number(BigInt.asIntN(32, field.varint)) }
      case 8:
        return { type: 'boolean', value: field.varint !== 0n }
      case 3:
      case 4:
        return { type: 'other', kind: 'float' }
      case 9:
      case 10:
      case 11:
      case 12:
        return { type: 'other', kind: 'color' }
      default:
        return { type: 'other', kind: `primitive ${field.number}` }
    }
  }
  return { type: 'other', kind: 'empty' }
}
