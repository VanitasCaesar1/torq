// A software authenticator: ES256 over WebCrypto, `none` attestation. It answers registration and sign-in options
// the way a browser would, so the tests need no browser.
const enc = new TextEncoder()

export const b64u = (bytes: Uint8Array | ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
export const fromB64u = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  )

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

// Just enough CBOR: unsigned and negative ints, byte strings, text strings, maps.
function cbor(value: unknown): Uint8Array {
  const head = (major: number, n: number) => {
    if (n < 24) return Uint8Array.of((major << 5) | n)
    if (n < 256) return Uint8Array.of((major << 5) | 24, n)
    return Uint8Array.of((major << 5) | 25, n >> 8, n & 255)
  }
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
  if (typeof value === 'string') return concat(head(3, enc.encode(value).length), enc.encode(value))
  if (value instanceof Uint8Array) return concat(head(2, value.length), value)
  if (value instanceof Map) return concat(head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]))
  throw new Error('unsupported cbor value')
}

// WebCrypto signs ECDSA as raw r||s; WebAuthn wants ASN.1 DER.
function derSignature(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    const v = b.slice(i)
    const body = v[0]! & 0x80 ? concat(Uint8Array.of(0), v) : v
    return concat(Uint8Array.of(0x02, body.length), body)
  }
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)))
  return concat(Uint8Array.of(0x30, body.length), body)
}

const FLAGS = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 }

export class SoftwareAuthenticator {
  credentialId = crypto.getRandomValues(new Uint8Array(32))
  userHandle: Uint8Array = new Uint8Array()
  counter = 0
  #keys!: CryptoKeyPair

  constructor(
    private origin: string,
    private rpId: string,
    private opts: { uv?: boolean } = {},
  ) {}

  async #rpIdHash() {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(this.rpId)))
  }

  /** Answers `navigator.credentials.create` for the registration options the server returned. */
  async register(options: {
    challenge: string
    rp: { id: string }
    user: { id: string }
    pubKeyCredParams: { alg: number }[]
  }) {
    if (!options.pubKeyCredParams.some((p) => p.alg === -7)) throw new Error('server did not offer ES256')
    if (options.rp.id !== this.rpId) throw new Error(`rp id ${options.rp.id} != ${this.rpId}`)
    this.#keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair
    this.userHandle = fromB64u(options.user.id)
    const jwk = (await crypto.subtle.exportKey('jwk', this.#keys.publicKey)) as JsonWebKey
    const cose = cbor(
      new Map<number, unknown>([
        [1, 2], // kty EC2
        [3, -7], // alg ES256
        [-1, 1], // crv P-256
        [-2, fromB64u(jwk.x!)],
        [-3, fromB64u(jwk.y!)],
      ]),
    )
    const flags = FLAGS.UP | (this.opts.uv === false ? 0 : FLAGS.UV) | FLAGS.AT | FLAGS.BE | FLAGS.BS
    const authData = concat(
      await this.#rpIdHash(),
      Uint8Array.of(flags),
      Uint8Array.of(0, 0, 0, 0),
      new Uint8Array(16), // aaguid: anonymous, as `none` attestation requires
      Uint8Array.of(this.credentialId.length >> 8, this.credentialId.length & 255),
      this.credentialId,
      cose,
    )
    const attestationObject = cbor(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    )
    const clientDataJSON = enc.encode(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: this.origin,
        crossOrigin: false,
      }),
    )
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: 'public-key',
      response: {
        clientDataJSON: b64u(clientDataJSON),
        attestationObject: b64u(attestationObject),
        transports: ['internal'],
        authenticatorData: b64u(authData),
        publicKeyAlgorithm: -7,
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    }
  }

  /** Answers `navigator.credentials.get` for the authentication options. */
  async authenticate(options: {
    challenge: string
    rpId: string
    allowCredentials?: { id: string }[]
    userVerification?: string
  }) {
    // A browser only offers a passkey the options allow.
    if (options.allowCredentials?.length && !options.allowCredentials.some((c) => c.id === b64u(this.credentialId))) {
      throw new Error('this authenticator has no credential the server allows')
    }
    if (options.rpId !== this.rpId) throw new Error(`rp id ${options.rpId} != ${this.rpId}`)
    this.counter += 1
    const flags = FLAGS.UP | (this.opts.uv === false ? 0 : FLAGS.UV) | FLAGS.BE | FLAGS.BS
    const authData = concat(
      await this.#rpIdHash(),
      Uint8Array.of(flags),
      Uint8Array.of(this.counter >>> 24, (this.counter >>> 16) & 255, (this.counter >>> 8) & 255, this.counter & 255),
    )
    const clientDataJSON = enc.encode(
      JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: this.origin, crossOrigin: false }),
    )
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', clientDataJSON))
    const raw = new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, this.#keys.privateKey, concat(authData, hash)),
    )
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: 'public-key',
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(derSignature(raw)),
        userHandle: b64u(this.userHandle),
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    }
  }
}
