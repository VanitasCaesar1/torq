// Generates vectors/launch.json for the launch-answer tests in TypeScript, Swift and Kotlin (protocol-v2.md).
// ECDSA signatures are randomized, so run this once and commit the JSON; do not regenerate it on every test run.
// Run: bun packages/torq-protocol/test/generate-launch-vectors.ts
// The keys in the file are throwaway test keys.
import {
  generateKeyPair,
  pemToDer,
  signLaunchAnswer,
  signStatement,
  statementText,
  verifyLaunchEnvelope,
  type AnswerRejectedReason,
} from '../src'

const SERVER = 'https://torq.example.com'

type Expected = { ok: true; answer: string; seq: number } | { ok: false; reason: AnswerRejectedReason }

interface Vector {
  name: string
  releasePublicKeys: string[]
  appId: string
  server: string
  statementSeq: number
  status: number
  request: string
  envelope: string
  expected: Expected
}

const encoder = new TextEncoder()
const release = await generateKeyPair()
const backup = await generateKeyPair()
const unknown = await generateKeyPair()
const server = await generateKeyPair()
const serverKey = await crypto.subtle.importKey(
  'pkcs8',
  pemToDer(server.privatePem, 'PRIVATE KEY'),
  { name: 'ECDSA', namedCurve: 'P-256' },
  false,
  ['sign'],
)
const releasePublicKeys = [`${release.keyId}:${release.publicSpkiBase64}`, `${backup.keyId}:${backup.publicSpkiBase64}`]

const request = JSON.stringify({
  appId: 'my-app',
  platform: 'ios',
  channel: 'production',
  installId: '2b6f0cc9-04d6-4f0b-9c1a-6f0f3c5f7a10',
  binaryVersion: '1.0.0',
  frameworkId: 'c'.repeat(64),
  currentUpdateId: null,
  failedUpdateIds: [],
  events: [],
  nonce: 'q83vEjRWeJq83vEjRWeJqg',
  framework: 'nitro-ui',
  statementSeq: 1790000000,
})

const updateAnswer = JSON.stringify({
  action: 'update',
  manifest: JSON.stringify({ v: 1, id: '0193a5c0-7b3e-7c1a-8f2d-3b5e9a1c4d6f', message: 'Café é 日本語' }),
  signature: 'A'.repeat(86),
  bundleUrl: `${SERVER}/v1/bundles/0193a5c0-7b3e-7c1a-8f2d-3b5e9a1c4d6f`,
  eventsAccepted: true,
  announcements: [{ id: 'a1', title: 'Maintenance', body: 'Back soon. É', url: 'https://example.com/status' }],
})
const noneAnswer = JSON.stringify({ action: 'none', eventsAccepted: true })
const rollbackAnswer = JSON.stringify({ action: 'rollBackToEmbedded', eventsAccepted: false })
const refusal = JSON.stringify({ error: 'invalid_request', message: 'channel has an invalid format' })

async function statementFor(over: { appId?: string; server?: string; seq?: number; signer?: string } = {}) {
  const text = statementText({
    appId: over.appId ?? 'my-app',
    key: server.publicSpkiBase64,
    seq: over.seq ?? 1790000000,
    server: over.server ?? SERVER,
    v: 1,
  })
  return { text, sig: await signStatement(text, over.signer ?? release.privatePem) }
}

async function envelope(status: number, req: string, answer: string, st: { text: string; sig: string }) {
  const sig = await signLaunchAnswer(serverKey, status, encoder.encode(req), answer)
  return { answer, sig, statement: st.text, statementSig: st.sig }
}

const base = await statementFor()
const vectors: Vector[] = []

async function add(
  name: string,
  parts: { status?: number; request?: string; envelope: string; statementSeq?: number; server?: string },
  expected: Vector['expected'],
) {
  vectors.push({
    name,
    releasePublicKeys,
    appId: 'my-app',
    server: parts.server ?? SERVER,
    statementSeq: parts.statementSeq ?? 1790000000,
    status: parts.status ?? 200,
    request: parts.request ?? request,
    envelope: parts.envelope,
    expected,
  })
}

const seq = 1790000000
const ok = (answer: string) => ({ ok: true as const, answer, seq })

// Valid answers.
for (const [name, answer] of [
  ['update with announcements and non-ASCII text', updateAnswer],
  ['none', noneAnswer],
  ['rollBackToEmbedded', rollbackAnswer],
] as const) {
  await add(`valid: ${name}`, { envelope: JSON.stringify(await envelope(200, request, answer, base)) }, ok(answer))
}
await add(
  'valid: signed 400 refusal',
  { status: 400, envelope: JSON.stringify(await envelope(400, request, refusal, base)) },
  ok(refusal),
)
await add(
  'valid: config server has a trailing slash',
  { server: `${SERVER}/`, envelope: JSON.stringify(await envelope(200, request, noneAnswer, base)) },
  ok(noneAnswer),
)
await add(
  'valid: statementSeq equal to the statement seq',
  { statementSeq: seq, envelope: JSON.stringify(await envelope(200, request, noneAnswer, base)) },
  ok(noneAnswer),
)
const backupStatement = await statementFor({ signer: backup.privatePem })
await add(
  'valid: statement signed by the backup release key',
  { envelope: JSON.stringify(await envelope(200, request, noneAnswer, backupStatement)) },
  ok(noneAnswer),
)
await add(
  'valid: statement seq above statementSeq',
  { statementSeq: 0, envelope: JSON.stringify(await envelope(200, request, noneAnswer, base)) },
  ok(noneAnswer),
)

// Tampered variants.
const good = await envelope(200, request, updateAnswer, base)
const flip = (text: string, from: string, to: string) => {
  if (!text.includes(from)) throw new Error(`cannot find ${from}`)
  return text.replace(from, to)
}
await add(
  'invalid: a request byte changed (the device sent a different request)',
  { request: flip(request, '"ios"', '"iox"'), envelope: JSON.stringify(good) },
  { ok: false, reason: 'bad_signature' },
)
await add(
  'invalid: an answer byte changed',
  { envelope: JSON.stringify({ ...good, answer: flip(good.answer, 'Maintenance', 'Maintenancf') }) },
  { ok: false, reason: 'bad_signature' },
)
await add(
  'invalid: status changed (a signed 200 replayed as 400)',
  { status: 400, envelope: JSON.stringify(good) },
  { ok: false, reason: 'bad_signature' },
)
await add(
  'invalid: a signed 400 replayed as 200',
  { status: 200, envelope: JSON.stringify(await envelope(400, request, refusal, base)) },
  { ok: false, reason: 'bad_signature' },
)
const { sig: _sig, ...noSig } = good
await add('invalid: sig missing', { envelope: JSON.stringify(noSig) }, { ok: false, reason: 'unsigned' })
await add(
  'invalid: only an answer, as a v2 server without the key sends',
  { envelope: JSON.stringify({ answer: noneAnswer }) },
  { ok: false, reason: 'unsigned' },
)
await add(
  'invalid: a bare answer, not an envelope (a v1 server)',
  { envelope: noneAnswer },
  { ok: false, reason: 'unsigned' },
)
await add('invalid: body is not JSON', { envelope: 'Bad gateway' }, { ok: false, reason: 'unsigned' })
const unknownStatement = await statementFor({ signer: unknown.privatePem })
await add(
  'invalid: statement signed by a key the binary does not trust',
  { envelope: JSON.stringify(await envelope(200, request, updateAnswer, unknownStatement)) },
  { ok: false, reason: 'bad_statement' },
)
const otherApp = await statementFor({ appId: 'other-app' })
await add(
  'invalid: statement for another app',
  { envelope: JSON.stringify(await envelope(200, request, updateAnswer, otherApp)) },
  { ok: false, reason: 'bad_statement' },
)
const otherServer = await statementFor({ server: 'https://other.example.com' })
await add(
  'invalid: statement for another server',
  { envelope: JSON.stringify(await envelope(200, request, updateAnswer, otherServer)) },
  { ok: false, reason: 'bad_statement' },
)
await add(
  'invalid: statement text changed after signing',
  { envelope: JSON.stringify({ ...good, statement: flip(good.statement, '"seq":1790000000', '"seq":1790000001') }) },
  { ok: false, reason: 'bad_statement' },
)
await add(
  'invalid: statementSig names an unknown key id',
  { envelope: JSON.stringify({ ...good, statementSig: `00000000.${good.statementSig.split('.')[1]}` }) },
  { ok: false, reason: 'bad_statement' },
)
const withExtra = JSON.stringify({ ...JSON.parse(base.text), extra: 1 })
const extraSig = await signStatement(withExtra, release.privatePem)
await add(
  'invalid: statement with an extra field, correctly signed',
  { envelope: JSON.stringify(await envelope(200, request, updateAnswer, { text: withExtra, sig: extraSig })) },
  { ok: false, reason: 'bad_statement' },
)
await add(
  'invalid: seq below statementSeq (an old statement after a rotation)',
  { statementSeq: seq + 1, envelope: JSON.stringify(good) },
  { ok: false, reason: 'old_statement' },
)
// The last byte of the point changed: the header still says P-256, but the point is off the curve.
const spki = Buffer.from(server.publicSpkiBase64, 'base64')
spki[spki.length - 1] = (spki.at(-1) ?? 0) ^ 0x01
const offCurveText = statementText({ appId: 'my-app', key: spki.toString('base64'), seq, server: SERVER, v: 1 })
const offCurve = { text: offCurveText, sig: await signStatement(offCurveText, release.privatePem) }
await add(
  'invalid: statement key is a P-256 header with a point off the curve, correctly signed',
  { envelope: JSON.stringify(await envelope(200, request, updateAnswer, offCurve)) },
  { ok: false, reason: 'bad_statement' },
)
const otherKey = await generateKeyPair()
const wrongServerKey = await crypto.subtle.importKey(
  'pkcs8',
  pemToDer(otherKey.privatePem, 'PRIVATE KEY'),
  { name: 'ECDSA', namedCurve: 'P-256' },
  false,
  ['sign'],
)
await add(
  'invalid: answer signed by a key the statement does not name',
  {
    envelope: JSON.stringify({
      ...good,
      sig: await signLaunchAnswer(wrongServerKey, 200, encoder.encode(request), updateAnswer),
    }),
  },
  { ok: false, reason: 'bad_signature' },
)

// Self-check: the reference verifier must give each expected result.
for (const v of vectors) {
  const got = await verifyLaunchEnvelope(
    { releasePublicKeys: v.releasePublicKeys, appId: v.appId, server: v.server, statementSeq: v.statementSeq },
    v.status,
    encoder.encode(v.request),
    v.envelope,
  )
  if (JSON.stringify(got) !== JSON.stringify(v.expected))
    throw new Error(`self-check failed: ${v.name}: ${JSON.stringify(got).slice(0, 200)}`)
}

const out = new URL('./vectors/launch.json', import.meta.url)
await Bun.write(
  out,
  JSON.stringify(
    {
      description: 'Launch answer vectors for protocol v2. Throwaway test keys. See generate-launch-vectors.ts.',
      releaseKeys: [release, backup].map((k) => ({
        keyId: k.keyId,
        publicSpkiBase64: k.publicSpkiBase64,
        privatePem: k.privatePem,
      })),
      serverKey: { keyId: server.keyId, publicSpkiBase64: server.publicSpkiBase64, privatePem: server.privatePem },
      vectors,
    },
    null,
    2,
  ) + '\n',
)
console.log(`wrote ${vectors.length} vectors`)
