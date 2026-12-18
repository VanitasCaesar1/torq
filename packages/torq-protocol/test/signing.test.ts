import { describe, expect, test } from 'bun:test'
import {
  base64UrlDecode,
  base64UrlEncode,
  canonicalManifest,
  generateKeyPair,
  keyIdOf,
  launchSignedBytes,
  pemToDer,
  sha256Hex,
  signLaunchAnswer,
  signManifest,
  signStatement,
  statementText,
  validateServerStatement,
  verifyLaunchEnvelope,
  verifyManifest,
} from '../src'
import { sampleManifest } from './helpers'

describe('signing', () => {
  test('sign then verify succeeds', async () => {
    const { privatePem, publicSpkiBase64 } = await generateKeyPair()
    const text = canonicalManifest(sampleManifest())
    const signature = await signManifest(text, privatePem)
    expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/)
    expect(await verifyManifest(text, signature, publicSpkiBase64)).toBe(true)
  })

  test('a one-byte change to the manifest fails', async () => {
    const { privatePem, publicSpkiBase64 } = await generateKeyPair()
    const text = canonicalManifest(sampleManifest())
    const signature = await signManifest(text, privatePem)
    const changed = text.replace('my-app', 'my-apq')
    expect(changed).not.toBe(text)
    expect(await verifyManifest(changed, signature, publicSpkiBase64)).toBe(false)
  })

  test('another key, a bad signature length and garbage fail without throwing', async () => {
    const a = await generateKeyPair()
    const b = await generateKeyPair()
    const text = canonicalManifest(sampleManifest())
    const signature = await signManifest(text, a.privatePem)
    expect(await verifyManifest(text, signature, b.publicSpkiBase64)).toBe(false)
    expect(await verifyManifest(text, signature.slice(0, 80), a.publicSpkiBase64)).toBe(false)
    expect(await verifyManifest(text, '!!!', a.publicSpkiBase64)).toBe(false)
    expect(await verifyManifest(text, signature, 'not base64 spki')).toBe(false)
  })

  test('keyId is the first 4 bytes of SHA-256 of the SPKI DER', async () => {
    const { publicSpkiBase64, keyId } = await generateKeyPair()
    const der = Uint8Array.from(atob(publicSpkiBase64), (c) => c.charCodeAt(0))
    expect(keyId).toMatch(/^[0-9a-f]{8}$/)
    expect(keyId).toBe(await keyIdOf(der))
    expect(keyId).toBe((await sha256Hex(der)).slice(0, 8))
  })

  test('private key is a PKCS8 PEM', async () => {
    const { privatePem } = await generateKeyPair()
    expect(privatePem.startsWith('-----BEGIN PRIVATE KEY-----\n')).toBe(true)
    expect(privatePem.trimEnd().endsWith('-----END PRIVATE KEY-----')).toBe(true)
  })
})

const encoder = new TextEncoder()
const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const

async function launchSetup() {
  const release = await generateKeyPair()
  const server = await generateKeyPair()
  const serverKey = await crypto.subtle.importKey('pkcs8', pemToDer(server.privatePem, 'PRIVATE KEY'), P256, false, [
    'sign',
  ])
  const text = statementText({
    appId: 'my-app',
    key: server.publicSpkiBase64,
    seq: 100,
    server: 'https://t.example',
    v: 1,
  })
  const statementSig = await signStatement(text, release.privatePem)
  const config = {
    releasePublicKeys: [`${release.keyId}:${release.publicSpkiBase64}`],
    appId: 'my-app',
    server: 'https://t.example/',
    statementSeq: 100,
  }
  const request = encoder.encode('{"nonce":"abc"}')
  const answer = '{"action":"none","eventsAccepted":true}'
  const sig = await signLaunchAnswer(serverKey, 200, request, answer)
  return { release, server, serverKey, text, statementSig, config, request, answer, sig }
}

// Notification user tokens are ES256 JWTs that a team's backend signs with any JWT library, and the server checks them
// with verifyManifest. RFC 7515, appendix A.3, is the standard ES256 example: if it verifies, so do tokens from those
// libraries.
describe('JWS ES256 compatibility', () => {
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
    y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
  }
  const signingInput =
    'eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ'
  const signature = 'DtEhU3ljbEg8L38VWAfUAqOyKAM6-Xx-F4GawxaepmXFCgfTjDxw5djxLa8ISlSApmWQxfKTUJqPP3-Kg6NU1Q'

  async function spkiBase64(): Promise<string> {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'])
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', key))))
  }

  test('verifies the RFC 7515 A.3 example and refuses it changed', async () => {
    const spki = await spkiBase64()
    expect(await verifyManifest(signingInput, signature, spki)).toBe(true)
    expect(await verifyManifest(`${signingInput}x`, signature, spki)).toBe(false)
  })
})

describe('base64url and PEM helpers', () => {
  test('base64UrlEncode and base64UrlDecode round trip, and decode refuses other characters', () => {
    const bytes = Uint8Array.from([251, 255, 0, 1, 2])
    expect(base64UrlEncode(bytes)).toBe('-_8AAQI')
    expect(Array.from(base64UrlDecode('-_8AAQI') ?? [])).toEqual(Array.from(bytes))
    expect(base64UrlDecode('a+b')).toBeNull()
  })

  test('pemToDer reads a PKCS8 block and refuses another label', async () => {
    const { privatePem } = await generateKeyPair()
    expect(pemToDer(privatePem, 'PRIVATE KEY').length).toBeGreaterThan(60)
    expect(() => pemToDer(privatePem, 'PUBLIC KEY')).toThrow()
  })
})

describe('statements', () => {
  test('statementText is canonical JSON with sorted keys and no spaces', () => {
    const text = statementText({ v: 1, server: 'https://t.example', seq: 5, key: 'K', appId: 'my-app' })
    expect(text).toBe('{"appId":"my-app","key":"K","seq":5,"server":"https://t.example","v":1}')
  })

  test('signStatement returns the signing key id, a dot and 86 base64url characters', async () => {
    const s = await launchSetup()
    expect(s.statementSig).toMatch(new RegExp(`^${s.release.keyId}\\.[A-Za-z0-9_-]{86}$`))
  })

  test('validateServerStatement accepts a good statement and refuses each broken one', async () => {
    const s = await launchSetup()
    const good = JSON.parse(s.text)
    expect(validateServerStatement(s.text)).toEqual(good)
    const bad = [
      '{',
      '[]',
      JSON.stringify({ ...good, extra: 1 }),
      JSON.stringify({ ...good, v: 2 }),
      JSON.stringify({ ...good, appId: 'Bad App' }),
      JSON.stringify({ ...good, key: 'AAAA' }),
      JSON.stringify({ ...good, seq: 0 }),
      JSON.stringify({ ...good, seq: 2 ** 31 }),
      JSON.stringify({ ...good, seq: 1.5 }),
      JSON.stringify({ ...good, server: '' }),
      JSON.stringify({ appId: good.appId, key: good.key, seq: good.seq, v: 1 }),
    ]
    for (const text of bad) expect(() => validateServerStatement(text)).toThrow()
    expect(validateServerStatement(JSON.stringify({ ...good, seq: 2 ** 31 - 1 })).seq).toBe(2 ** 31 - 1)
  })
})

describe('launch answers', () => {
  test('launchSignedBytes is the prefix, the status, the request hash and the answer', async () => {
    const request = encoder.encode('hello')
    const bytes = await launchSignedBytes(400, request, 'é')
    const head = encoder.encode('torq-launch-v2\n400\n')
    expect(new TextDecoder().decode(bytes.slice(0, head.length))).toBe('torq-launch-v2\n400\n')
    expect(head.length).toBe(19)
    const hash = (await sha256Hex(request)).match(/../g)!.map((h) => parseInt(h, 16))
    expect(Array.from(bytes.slice(19, 51))).toEqual(hash)
    expect(Array.from(bytes.slice(51))).toEqual(Array.from(encoder.encode('é')))
  })

  test('a signed envelope verifies and returns the answer and the statement seq', async () => {
    const s = await launchSetup()
    const envelope = JSON.stringify({ answer: s.answer, sig: s.sig, statement: s.text, statementSig: s.statementSig })
    expect(await verifyLaunchEnvelope(s.config, 200, s.request, envelope)).toEqual({
      ok: true,
      answer: s.answer,
      seq: 100,
    })
    expect(s.sig).toMatch(/^[A-Za-z0-9_-]{86}$/)
  })

  test('a changed request, a changed status and a seq above the statement fail with the right reason', async () => {
    const s = await launchSetup()
    const envelope = JSON.stringify({ answer: s.answer, sig: s.sig, statement: s.text, statementSig: s.statementSig })
    const other = encoder.encode('{"nonce":"abd"}')
    expect(await verifyLaunchEnvelope(s.config, 200, other, envelope)).toEqual({ ok: false, reason: 'bad_signature' })
    expect(await verifyLaunchEnvelope(s.config, 400, s.request, envelope)).toEqual({
      ok: false,
      reason: 'bad_signature',
    })
    expect(await verifyLaunchEnvelope({ ...s.config, statementSeq: 101 }, 200, s.request, envelope)).toEqual({
      ok: false,
      reason: 'old_statement',
    })
  })

  test('the checks run in order: a missing field first, then the statement, then its age', async () => {
    const s = await launchSetup()
    const envelope = { answer: s.answer, sig: 'x', statement: s.text, statementSig: s.statementSig }
    // Unsigned wins over everything else.
    expect(
      await verifyLaunchEnvelope(s.config, 200, s.request, JSON.stringify({ ...envelope, sig: undefined })),
    ).toEqual({
      ok: false,
      reason: 'unsigned',
    })
    // A bad statement wins over an old one and a bad sig.
    expect(
      await verifyLaunchEnvelope(
        { ...s.config, appId: 'other', statementSeq: 999 },
        200,
        s.request,
        JSON.stringify(envelope),
      ),
    ).toEqual({ ok: false, reason: 'bad_statement' })
    // An old statement wins over a bad sig.
    expect(
      await verifyLaunchEnvelope({ ...s.config, statementSeq: 999 }, 200, s.request, JSON.stringify(envelope)),
    ).toEqual({
      ok: false,
      reason: 'old_statement',
    })
  })

  test('signLaunchAnswer on a 1.7 KB answer averages under 1 ms', async () => {
    const s = await launchSetup()
    const answer = JSON.stringify({ action: 'none', eventsAccepted: true, pad: 'x'.repeat(1700) })
    const request = encoder.encode('r'.repeat(600))
    await signLaunchAnswer(s.serverKey, 200, request, answer)
    const runs = 200
    const start = performance.now()
    for (let i = 0; i < runs; i++) await signLaunchAnswer(s.serverKey, 200, request, answer)
    expect((performance.now() - start) / runs).toBeLessThan(1)
  })
})
