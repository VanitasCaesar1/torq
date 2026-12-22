// A minimal writer of binary XML, the form of an .apk's `AndroidManifest.xml`, for the tests whose manifest is known only
// as they run (a sim build holds a key made for it). The fixtures in `manifests/` come from aapt2; this writes only what
// the reader looks at: elements, and attributes with text values.

export interface ManifestText {
  package: string
  versionName: string
  versionCode: string
  metaData: Record<string, string>
}

const ANDROID_NS = 'http://schemas.android.com/apk/res/android'
const NONE = 0xffffffff

const u16 = (...values: number[]) => values.flatMap((v) => [v & 255, (v >>> 8) & 255])
const u32 = (...values: number[]) => values.flatMap((v) => u16(v & 0xffff, v >>> 16))
const chunk = (type: number, headerSize: number, body: number[]) => [
  ...u16(type, headerSize),
  ...u32(8 + body.length),
  ...body,
]

interface Element {
  name: string
  attributes: [ns: string, name: string, value: string][]
  children: Element[]
}

export function axml(manifest: ManifestText): Uint8Array {
  const root: Element = {
    name: 'manifest',
    attributes: [
      ['', 'package', manifest.package],
      [ANDROID_NS, 'versionCode', manifest.versionCode],
      [ANDROID_NS, 'versionName', manifest.versionName],
    ],
    children: [
      {
        name: 'application',
        attributes: [],
        children: Object.entries(manifest.metaData).map(([name, value]) => ({
          name: 'meta-data',
          attributes: [
            [ANDROID_NS, 'name', name],
            [ANDROID_NS, 'value', value],
          ],
          children: [],
        })),
      },
    ],
  }
  const strings: string[] = []
  const index = (text: string) => {
    if (text === '') return NONE
    const at = strings.indexOf(text)
    return at >= 0 ? at : strings.push(text) - 1
  }
  const write = (element: Element): number[] => {
    const name = index(element.name)
    const attributes = element.attributes.flatMap(([ns, key, value]) => [
      ...u32(index(ns), index(key), index(value)),
      // A `Res_value`: its size, a zero byte, the type (3 is a string) and the string's index.
      ...u16(8),
      0,
      3,
      ...u32(index(value)),
    ])
    return [
      ...chunk(0x0102, 16, [
        ...u32(1, NONE, NONE, name),
        ...u16(20, 20, element.attributes.length, 0, 0, 0),
        ...attributes,
      ]),
      ...element.children.flatMap(write),
      ...chunk(0x0103, 16, u32(1, NONE, NONE, name)),
    ]
  }
  const body = write(root)

  const offsets: number[] = []
  const data: number[] = []
  for (const text of strings) {
    offsets.push(data.length)
    data.push(...u16(text.length, ...Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)), 0))
  }
  while (data.length % 4 !== 0) data.push(0)
  const header = 28
  const pool = chunk(0x0001, header, [
    ...u32(strings.length, 0, 0, header + offsets.length * 4, 0),
    ...u32(...offsets),
    ...data,
  ])
  return new Uint8Array(chunk(0x0003, 8, [...pool, ...body]))
}
