import { ValidationError, validateServerStatement } from './api'
import type { AnswerRejectedReason, ServerStatement } from './api'
import { canonicalJson, sha256Hex } from './manifest'

const encoder = new TextEncoder()
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  try {
    return fromBase64(padded)
  } catch {
    return null
  }
}

function pemEncode(der: Uint8Array, label: string): string {
  const lines = toBase64(der).match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

export function pemToDer(pem: string, label: string): Uint8Array<ArrayBuffer> {
  const match = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem)
  if (!match?.[1]) throw new Error(`expected a ${label} PEM block`)
  return fromBase64(match[1].replace(/\s+/g, ''))
}

/** First 4 bytes of SHA-256 of the SPKI DER, as 8 lowercase hex characters. */
export async function keyIdOf(spkiBytes: Uint8Array): Promise<string> {
  return (await sha256Hex(spkiBytes)).slice(0, 8)
}

export async function generateKeyPair(): Promise<{
  privatePem: string
  publicSpkiBase64: string
  keyId: string
}> {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify'])
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))
  return {
    privatePem: pemEncode(pkcs8, 'PRIVATE KEY'),
    publicSpkiBase64: toBase64(spki),
    keyId: await keyIdOf(spki),
  }
}

/** Signs the exact UTF-8 bytes of the manifest. Returns base64url of the 64-byte r || s signature. */
export async function signManifest(text: string, privatePem: string): Promise<string> {
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(privatePem, 'PRIVATE KEY'), ECDSA, false, ['sign'])
  const signature = new Uint8Array(await crypto.subtle.sign(SIGN, key, encoder.encode(text)))
  return base64UrlEncode(signature)
}

export async function verifyManifest(text: string, signature: string, publicSpkiBase64: string): Promise<boolean> {
  const raw = base64UrlDecode(signature)
  if (!raw || raw.length !== 64) return false
  try {
    const key = await crypto.subtle.importKey('spki', fromBase64(publicSpkiBase64), ECDSA, false, ['verify'])
    return await crypto.subtle.verify(SIGN, key, raw, encoder.encode(text))
  } catch {
    return false
  }
}

// ---- Protocol v2: server key statements and signed launch answers (protocol-v2.md) -------------------------------

const STATEMENT_PREFIX = 'torq-server-key-v1\n'
const LAUNCH_PREFIX = 'torq-launch-v2\n'

/** The canonical JSON of a statement: sorted keys, no spaces. This is the exact text that gets signed. */
export function statementText(fields: ServerStatement): string {
  return canonicalJson({ appId: fields.appId, key: fields.key, seq: fields.seq, server: fields.server, v: fields.v })
}

/** Signs a statement with a release key. Returns `<keyId>.<base64url r||s>`, the keyId being the signing key's. */
export async function signStatement(text: string, releasePrivatePem: string): Promise<string> {
  const key = await crypto.subtle.importKey('pkcs8', pemToDer(releasePrivatePem, 'PRIVATE KEY'), ECDSA, true, ['sign'])
  // The PKCS #8 holds no public half, so rebuild it from the JWK to get the keyId.
  const { d: _d, key_ops: _ops, ...publicJwk } = await crypto.subtle.exportKey('jwk', key)
  const publicKey = await crypto.subtle.importKey('jwk', publicJwk, ECDSA, true, ['verify'])
  const keyId = await keyIdOf(new Uint8Array(await crypto.subtle.exportKey('spki', publicKey)))
  const signature = new Uint8Array(await crypto.subtle.sign(SIGN, key, encoder.encode(STATEMENT_PREFIX + text)))
  return `${keyId}.${base64UrlEncode(signature)}`
}

/** `M`, the bytes the server key signs: prefix, the status as 3 digits, SHA-256 of the request, the answer. */
export async function launchSignedBytes(
  status: number,
  requestBytes: Uint8Array,
  answer: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const head = encoder.encode(`${LAUNCH_PREFIX}${String(status).padStart(3, '0')}\n`)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(requestBytes)))
  const tail = encoder.encode(answer)
  const out = new Uint8Array(head.length + hash.length + tail.length)
  out.set(head, 0)
  out.set(hash, head.length)
  out.set(tail, head.length + hash.length)
  return out
}

/** Signs a launch answer with the server key. Returns base64url of the 64-byte r || s signature. */
export async function signLaunchAnswer(
  serverKey: CryptoKey,
  status: number,
  requestBytes: Uint8Array,
  answer: string,
): Promise<string> {
  const signed = await launchSignedBytes(status, requestBytes, answer)
  return base64UrlEncode(new Uint8Array(await crypto.subtle.sign(SIGN, serverKey, signed)))
}

export interface LaunchEnvelopeConfig {
  /** The binary's release keys, each `<keyId>:<base64 SPKI DER>`. */
  releasePublicKeys: string[]
  appId: string
  /** The native config's `Server`. Trailing slashes are trimmed before it is compared with the statement. */
  server: string
  /** The higher of the highest `seq` the device accepted and the config's `MinStatementSeq`. */
  statementSeq: number
}

export type LaunchEnvelopeResult =
  { ok: true; answer: string; seq: number } | { ok: false; reason: AnswerRejectedReason }

// Imports a base64 SPKI for verifying, or gives null when it is not a usable P-256 key (a point off the curve).
async function importVerifyKey(spkiBase64: string): Promise<CryptoKey | null> {
  try {
    return await crypto.subtle.importKey('spki', fromBase64(spkiBase64), ECDSA, false, ['verify'])
  } catch {
    return null
  }
}

async function verifyRaw(key: CryptoKey | null, signature: string, data: Uint8Array): Promise<boolean> {
  const raw = base64UrlDecode(signature)
  if (!key || !raw || raw.length !== 64) return false
  try {
    return await crypto.subtle.verify(SIGN, key, raw, data)
  } catch {
    return false
  }
}

/**
 * Checks a launch envelope in the device's order: unsigned, bad_statement, old_statement, bad_signature. It is the
 * reference the Swift and Kotlin code follows. `requestBytes` are the exact bytes the device sent.
 */
export async function verifyLaunchEnvelope(
  config: LaunchEnvelopeConfig,
  status: number,
  requestBytes: Uint8Array,
  envelopeText: string,
): Promise<LaunchEnvelopeResult> {
  let envelope: unknown
  try {
    envelope = JSON.parse(envelopeText)
  } catch {
    return { ok: false, reason: 'unsigned' }
  }
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    return { ok: false, reason: 'unsigned' }
  }
  const { answer, sig, statement, statementSig } = envelope as Record<string, unknown>
  if (
    typeof answer !== 'string' ||
    typeof sig !== 'string' ||
    typeof statement !== 'string' ||
    typeof statementSig !== 'string'
  ) {
    return { ok: false, reason: 'unsigned' }
  }

  const bad = { ok: false, reason: 'bad_statement' } as const
  const dot = statementSig.indexOf('.')
  if (dot < 0) return bad
  const keyId = statementSig.slice(0, dot)
  const line = config.releasePublicKeys.find((entry) => entry.slice(0, entry.indexOf(':')) === keyId)
  if (!line) return bad
  const releaseKey = line.slice(line.indexOf(':') + 1)
  const statementBytes = encoder.encode(STATEMENT_PREFIX + statement)
  if (!(await verifyRaw(await importVerifyKey(releaseKey), statementSig.slice(dot + 1), statementBytes))) return bad
  let parsed: ServerStatement
  try {
    parsed = validateServerStatement(statement)
  } catch (error) {
    if (error instanceof ValidationError) return bad
    throw error
  }
  if (parsed.appId !== config.appId || parsed.server !== config.server.replace(/\/+$/, '')) return bad
  // A key with the right header but a point off the curve is a bad statement, not a bad answer signature.
  const serverKey = await importVerifyKey(parsed.key)
  if (!serverKey) return bad

  if (parsed.seq < config.statementSeq) return { ok: false, reason: 'old_statement' }

  const signed = await launchSignedBytes(status, requestBytes, answer)
  if (!(await verifyRaw(serverKey, sig, signed))) return { ok: false, reason: 'bad_signature' }
  return { ok: true, answer, seq: parsed.seq }
}
