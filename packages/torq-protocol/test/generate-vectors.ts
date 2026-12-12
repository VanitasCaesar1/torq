// Generates vectors/signing.json for the Swift and Kotlin tests (Phase 4).
// Run: bun packages/torq-protocol/test/generate-vectors.ts
//
// That rewrites the whole file with fresh signatures, which the native tests do not need. A later design adds its case
// with an `--append-<name>` flag instead, so the vectors already in the file keep their bytes.
// Run: bun packages/torq-protocol/test/generate-vectors.ts --append-react-native
import { canonicalManifest, generateKeyPair, signManifest, verifyManifest } from '../src'
import { sampleManifest } from './helpers'

interface Vector {
  name: string
  valid: boolean
  publicSpkiBase64: string
  manifest: string
  signature: string
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))
}

const out = new URL('./vectors/signing.json', import.meta.url)

// React Native, without assets (react-native.md, section 9): appended after the existing cases, never regenerated.
if (process.argv.includes('--append-react-native')) {
  const existing = (await Bun.file(out).json()) as Vector[]
  const name = 'valid: react-native manifest without assets'
  if (existing.some((v) => v.name === name)) throw new Error(`already in signing.json: ${name}`)
  const key = await generateKeyPair()
  const manifest = canonicalManifest(
    sampleManifest({
      id: Bun.randomUUIDv7(),
      keyId: key.keyId,
      framework: 'react-native',
      requires: { classes: [], images: [], fonts: [] },
    }),
  )
  const signature = await signManifest(manifest, key.privatePem)
  if (!(await verifyManifest(manifest, signature, key.publicSpkiBase64))) throw new Error(`self-check failed: ${name}`)
  await Bun.write(
    out,
    JSON.stringify(
      [...existing, { name, valid: true, publicSpkiBase64: key.publicSpkiBase64, manifest, signature }],
      null,
      2,
    ) + '\n',
  )
  console.log(`appended "${name}"`)
  process.exit(0)
}

const isZeroLead = (part: Uint8Array) => part[0] === 0
const isHighBit = (part: Uint8Array) => (part[0] ?? 0) >= 0x80

// Each wanted kind needs some signatures: r or s with a leading 0x00 byte
// (trimmed in DER) and r or s with the high bit set (padded with 0x00 in DER).
const wanted: Record<string, { want: number; test: (r: Uint8Array, s: Uint8Array) => boolean }> = {
  'r leading 0x00': { want: 3, test: (r) => isZeroLead(r) },
  's leading 0x00': { want: 3, test: (_r, s) => isZeroLead(s) },
  'r high bit': { want: 3, test: (r) => isHighBit(r) },
  's high bit': { want: 3, test: (_r, s) => isHighBit(s) },
}

const valid: Vector[] = []
const counts = Object.fromEntries(Object.keys(wanted).map((k) => [k, 0]))
let plain = 0
type Key = { privatePem: string; publicSpkiBase64: string; keyId: string }
let first: Key | null = null

for (let i = 0; valid.length < 20 && i < 200_000; i++) {
  // Reuse one key for part of the cases and use fresh keys for the rest.
  const key: Key = i % 2 === 0 && first ? first : await generateKeyPair()
  first ??= key
  const manifest = canonicalManifest(
    sampleManifest({ id: Bun.randomUUIDv7(), keyId: key.keyId, message: i % 3 === 0 ? `case ${i} é` : undefined }),
  )
  const signature = await signManifest(manifest, key.privatePem)
  const raw = fromBase64Url(signature)
  const r = raw.slice(0, 32)
  const s = raw.slice(32)

  let kind: string | null = null
  for (const [name, spec] of Object.entries(wanted)) {
    if (counts[name]! < spec.want && spec.test(r, s)) {
      kind = name
      counts[name]!++
      break
    }
  }
  if (kind === null) {
    if (plain >= 20 - Object.values(wanted).reduce((n, w) => n + w.want, 0)) continue
    plain++
    kind = 'plain'
  }
  valid.push({
    name: `valid: ${kind} #${valid.length + 1}`,
    valid: true,
    publicSpkiBase64: key.publicSpkiBase64,
    manifest,
    signature,
  })
}

if (valid.length !== 20) throw new Error(`only generated ${valid.length} valid vectors: ${JSON.stringify(counts)}`)
for (const v of valid) {
  if (!(await verifyManifest(v.manifest, v.signature, v.publicSpkiBase64)))
    throw new Error(`self-check failed: ${v.name}`)
}

const a = await generateKeyPair()
const b = await generateKeyPair()
const text = canonicalManifest(sampleManifest({ id: Bun.randomUUIDv7(), keyId: a.keyId }))
const sig = await signManifest(text, a.privatePem)
const invalid: Vector[] = [
  {
    name: 'invalid: manifest changed by one byte',
    valid: false,
    publicSpkiBase64: a.publicSpkiBase64,
    manifest: text.replace('my-app', 'my-apq'),
    signature: sig,
  },
  {
    name: 'invalid: signed by another key',
    valid: false,
    publicSpkiBase64: b.publicSpkiBase64,
    manifest: text,
    signature: sig,
  },
  {
    name: 'invalid: signature truncated',
    valid: false,
    publicSpkiBase64: a.publicSpkiBase64,
    manifest: text,
    signature: sig.slice(0, 60),
  },
]
for (const v of invalid) {
  if (await verifyManifest(v.manifest, v.signature, v.publicSpkiBase64)) throw new Error(`should be invalid: ${v.name}`)
}

await Bun.write(out, JSON.stringify([...valid, ...invalid], null, 2) + '\n')
console.log(`wrote ${valid.length + invalid.length} vectors`, counts)
