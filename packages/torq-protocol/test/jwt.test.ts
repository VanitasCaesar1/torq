import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync, createVerify, verify } from 'node:crypto'
import { base64UrlDecode, googleServiceAccountToken, signEs256Jwt } from '../src'

const decode = (part: string) => JSON.parse(new TextDecoder().decode(base64UrlDecode(part) as Uint8Array))

describe('signEs256Jwt', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string

  test('makes a JWT that the public key verifies', async () => {
    const jwt = await signEs256Jwt({ kid: 'KEY1234567', typ: 'JWT' }, { iss: 'issuer', iat: 1, exp: 2 }, pem)
    const [head, body, signature] = jwt.split('.') as [string, string, string]
    expect(decode(head)).toEqual({ kid: 'KEY1234567', typ: 'JWT', alg: 'ES256' })
    expect(decode(body)).toEqual({ iss: 'issuer', iat: 1, exp: 2 })
    const raw = base64UrlDecode(signature) as Uint8Array
    expect(raw.length).toBe(64)
    expect(
      verify('sha256', Buffer.from(`${head}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(raw)),
    ).toBe(true)
  })

  test('refuses a key that is not PKCS #8 P-256, without repeating it', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
    for (const bad of ['not a key', rsa as string]) {
      const error = await signEs256Jwt({}, {}, bad).catch((e: Error) => e)
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('could not read the private key')
      expect((error as Error).message).not.toContain('MII')
    }
  })
})

describe('googleServiceAccountToken', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const account = JSON.stringify({
    type: 'service_account',
    client_email: 'torq@example.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  })

  test('posts an RS256 assertion and returns the access token', async () => {
    const seen: { url: string; body: URLSearchParams }[] = []
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, body: init.body as URLSearchParams })
      return Response.json({ access_token: 'ya29.token', expires_in: 3600 })
    }) as unknown as typeof fetch
    const token = await googleServiceAccountToken(
      account,
      'https://www.googleapis.com/auth/androidpublisher',
      fake,
      1000,
    )
    expect(token).toBe('ya29.token')
    expect(seen[0]?.url).toBe('https://oauth2.googleapis.com/token')
    expect(seen[0]?.body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const assertion = seen[0]?.body.get('assertion') as string
    const [head, body, signature] = assertion.split('.') as [string, string, string]
    expect(decode(head)).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(decode(body)).toEqual({
      iss: 'torq@example.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1000,
      exp: 4600,
    })
    const verifier = createVerify('RSA-SHA256').update(`${head}.${body}`)
    expect(verifier.verify(publicKey, Buffer.from(base64UrlDecode(signature) as Uint8Array))).toBe(true)
  })

  test('names the status and Google error code on a refusal, and nothing else', async () => {
    const fake = (async () =>
      Response.json(
        { error: 'invalid_grant', error_description: 'secret detail' },
        { status: 400 },
      )) as unknown as typeof fetch
    const error = await googleServiceAccountToken(account, 'scope', fake).catch((e: Error) => e)
    expect((error as Error).message).toBe('Google refused the service account (400: invalid_grant)')
  })

  test('refuses a key file without the fields', async () => {
    const never = (async () => {
      throw new Error('no network')
    }) as unknown as typeof fetch
    await expect(googleServiceAccountToken('{}', 's', never)).rejects.toThrow('no client_email')
    await expect(googleServiceAccountToken('nope', 's', never)).rejects.toThrow('not valid JSON')
  })
})
