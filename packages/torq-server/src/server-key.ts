// The server key slots (protocol-v2.md, "Server"). Three optional secrets of the device Worker, or three `.env` values on
// Docker: `TORQ_SERVER_KEY_A` and `TORQ_SERVER_KEY_B` (each the base64 of a PKCS #8 DER) and `TORQ_SERVER_KEY_CURRENT`
// (`A` or `B`). The keys are imported once per isolate. A slot that does not parse keeps its error and never throws.
import { keyIdOf } from 'torq-protocol'

export interface KeyEnv {
  TORQ_SERVER_KEY_A?: string
  TORQ_SERVER_KEY_B?: string
  TORQ_SERVER_KEY_CURRENT?: string
}

export type SlotName = 'A' | 'B'

/** A slot that holds a key the server can sign with. */
export interface ServerKey {
  slot: SlotName
  /** First 4 bytes of SHA-256 of the SPKI DER, as 8 hex characters. */
  keyId: string
  /** The public half, SPKI DER as base64. */
  spki: string
  /** Signs launch answers. Nothing else uses it. */
  key: CryptoKey
}

export interface ServerKeys {
  /** The slot `TORQ_SERVER_KEY_CURRENT` names, when it holds a usable key. */
  current: ServerKey | null
  /** The other slot, when it holds a usable key. */
  previous: ServerKey | null
  /** Short texts for slots that do not parse or settings that make no sense. Never holds key material. */
  errors: string[]
  /** The usable key with this keyId, in either slot. */
  keyFor(keyId: string): ServerKey | null
}

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))

async function importSlot(slot: SlotName, value: string): Promise<ServerKey> {
  // PKCS #8 DER of a P-256 key is 138 bytes; the length check keeps a stray value from reaching `importKey`.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 400) throw new Error('not base64')
  const der = Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', der, ECDSA, true, ['sign'])
  // A PKCS #8 holds no public half here, so rebuild it from the JWK to get the SPKI.
  const { d: _d, key_ops: _ops, ...publicJwk } = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey
  const publicKey = await crypto.subtle.importKey('jwk', publicJwk, ECDSA, true, ['verify'])
  const spki = new Uint8Array((await crypto.subtle.exportKey('spki', publicKey)) as ArrayBuffer)
  return { slot, keyId: await keyIdOf(spki), spki: toBase64(spki), key }
}

async function load(a: string, b: string, current: string): Promise<ServerKeys> {
  const errors: string[] = []
  const parsed: Record<SlotName, ServerKey | null> = { A: null, B: null }
  for (const [slot, value] of [
    ['A', a],
    ['B', b],
  ] as const) {
    if (value === '') continue
    try {
      parsed[slot] = await importSlot(slot, value)
    } catch {
      errors.push(`TORQ_SERVER_KEY_${slot} is not a base64 PKCS #8 P-256 key`)
    }
  }
  let currentSlot: SlotName | null = null
  if (current === 'A' || current === 'B') currentSlot = current
  else if (current !== '') errors.push('TORQ_SERVER_KEY_CURRENT must be A or B')
  const slotSet = (slot: SlotName) => (slot === 'A' ? a : b) !== ''
  if (currentSlot !== null && !slotSet(currentSlot)) {
    errors.push(`TORQ_SERVER_KEY_CURRENT names slot ${currentSlot}, which is empty`)
  }
  const currentKey = currentSlot === null ? null : parsed[currentSlot]
  const other = currentSlot === null ? null : parsed[currentSlot === 'A' ? 'B' : 'A']
  return {
    current: currentKey,
    previous: other,
    errors,
    keyFor: (keyId) => [parsed.A, parsed.B].find((key) => key !== null && key.keyId === keyId) ?? null,
  }
}

let cached: { id: string; keys: Promise<ServerKeys> } | null = null

/**
 * The keys in `env`, imported once per isolate. The cache is keyed by the three secret values, so a test that changes
 * `env` gets the new keys with no reset, and a rotation takes effect on the next request.
 */
export function serverKeys(env: KeyEnv): Promise<ServerKeys> {
  const a = env.TORQ_SERVER_KEY_A?.trim() ?? ''
  const b = env.TORQ_SERVER_KEY_B?.trim() ?? ''
  const current = env.TORQ_SERVER_KEY_CURRENT?.trim() ?? ''
  const id = `${a}\n${b}\n${current}`
  if (cached?.id !== id) cached = { id, keys: load(a, b, current) }
  return cached.keys
}
