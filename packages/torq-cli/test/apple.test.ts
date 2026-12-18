import { afterAll, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppleClient, AppleError } from '../src/ship/stores/apple'
import { fileDigests, uploadIpa, waitForBuild } from '../src/ship/stores/apple-upload'
import { RETRY_WAITS_MS } from '../src/ship/stores/play'
import { BUNDLE_ID, PART_HOST, PRESIGNED_QUERY, fakeApple, type AppleCall } from './apple-fake'

const work = mkdtempSync(join(tmpdir(), 'torq-apple-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const KEY_ID = 'ABCDE12345'
const ISSUER = '11111111-2222-3333-4444-555555555555'

interface Harness {
  apple: ReturnType<typeof fakeApple>
  client: AppleClient
  sleeps: number[]
  registered: string[]
  clock: { now: number }
}

function harness(options: { parts?: number } = {}): Harness {
  const apple = fakeApple(options)
  const sleeps: number[] = []
  const registered: string[] = []
  const clock = { now: 1_800_000_000 }
  const client = new AppleClient(
    { keyId: KEY_ID, issuerId: ISSUER, privateKey },
    {
      fetch: apple.fetch,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      now: () => clock.now,
      register: (value) => registered.push(value),
    },
  )
  return { apple, client, sleeps, registered, clock }
}

const decode = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
const bearer = (call: AppleCall | undefined): string => (call?.authorization ?? '').replace(/^Bearer /, '')

describe('AppleClient tokens', () => {
  test('a token is ES256 with the key id, the issuer, the audience and a life of 20 minutes or less', async () => {
    const h = harness()
    await h.client.appExists(BUNDLE_ID)
    const token = bearer(h.apple.calls[0])
    const [header, claims, signature] = token.split('.') as [string, string, string]
    expect(decode(header)).toMatchObject({ alg: 'ES256', kid: KEY_ID })
    const body = decode(claims) as { iss: string; aud: string; iat: number; exp: number }
    expect(body).toMatchObject({ iss: ISSUER, aud: 'appstoreconnect-v1', iat: h.clock.now })
    expect(body.exp - body.iat).toBeLessThanOrEqual(20 * 60)
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        { key: pair.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true)
    expect(h.registered).toEqual([token])
  })

  test('a token is kept while it has time left and signed again when it is near expiry', async () => {
    const h = harness()
    await h.client.appExists(BUNDLE_ID)
    h.clock.now += 5 * 60
    await h.client.appExists(BUNDLE_ID)
    expect(new Set(h.apple.calls.map((call) => call.authorization)).size).toBe(1)
    // 14 minutes in: under 2 minutes of the 15 are left.
    h.clock.now += 9 * 60
    await h.client.appExists(BUNDLE_ID)
    const tokens = h.apple.calls.map((call) => bearer(call))
    expect(new Set(tokens).size).toBe(2)
    const second = decode(tokens[2]?.split('.')[1] as string) as { iat: number; exp: number }
    expect(second.iat).toBe(h.clock.now)
    expect(second.exp - second.iat).toBeLessThanOrEqual(20 * 60)
    // Every token is registered as a secret.
    expect(h.registered).toEqual([...new Set(tokens)])
  })

  test('a key that is not a P-256 key fails without repeating it', async () => {
    const apple = fakeApple()
    const client = new AppleClient(
      { keyId: KEY_ID, issuerId: ISSUER, privateKey: 'not a key' },
      { fetch: apple.fetch, sleep: async () => {} },
    )
    const error = await client.appExists(BUNDLE_ID).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AppleError)
    expect((error as Error).message).toContain('could not read the private key')
    expect((error as Error).message).not.toContain('not a key')
    expect(apple.calls).toEqual([])
  })
})

describe('AppleClient reads', () => {
  test('appExists gives the app id, or null when the key sees no such app', async () => {
    const h = harness()
    expect(await h.client.appExists(BUNDLE_ID)).toBe('6400000001')
    const call = h.apple.calls[0] as AppleCall
    expect(call.key).toBe('GET apps')
    expect(new URL(call.url).searchParams.get('filter[bundleId]')).toBe(BUNDLE_ID)
    h.apple.answer('GET apps', { fixture: 'apps-empty' })
    expect(await h.client.appExists(BUNDLE_ID)).toBeNull()
  })

  test('highestBuild is the largest number across pages, compared as numbers', async () => {
    const h = harness()
    h.apple.answer('GET builds', { fixture: 'builds-page-1' }, { fixture: 'builds-page-2' })
    expect(await h.client.highestBuild('6400000001', '2.4.0')).toBe(10)
    const first = new URL(h.apple.calls[0]?.url as string).searchParams
    expect(first.get('filter[app]')).toBe('6400000001')
    expect(first.get('filter[preReleaseVersion.version]')).toBe('2.4.0')
    expect(h.apple.count('GET builds')).toBe(2)
    h.apple.answer('GET builds', { fixture: 'builds-empty' })
    expect(await h.client.highestBuild('6400000001', '2.5.0')).toBe(0)
  })

  test('buildState maps processingState, and is null while Apple lists no such build', async () => {
    const h = harness()
    const state = async (name: string) => {
      h.apple.answer('GET builds', { fixture: name })
      return h.client.buildState('6400000001', '2.4.0', 45)
    }
    expect(await state('build-processing')).toMatchObject({ id: 'build-0045', state: 'processing' })
    expect(await state('build-valid')).toMatchObject({ state: 'ready', processingState: 'VALID' })
    expect(await state('build-failed')).toMatchObject({ state: 'failed', processingState: 'FAILED' })
    expect(await state('build-invalid')).toMatchObject({ state: 'failed', processingState: 'INVALID' })
    expect(await state('builds-empty')).toBeNull()
    expect(new URL(h.apple.calls.at(-1)?.url as string).searchParams.get('filter[version]')).toBe('45')
  })

  test('a pagination link to another host is refused', async () => {
    const h = harness()
    h.apple.answer('GET builds', {
      body: { data: [], links: { next: 'https://evil.example.com/v1/builds?cursor=1' } },
    })
    const error = await h.client.highestBuild('1', '1.0').catch((e: unknown) => e)
    expect((error as Error).message).toContain('another host')
    expect(h.apple.calls).toHaveLength(1)
  })
})

describe('AppleClient errors and retries', () => {
  test('429 and 5xx are retried after 1, 4 and 16 seconds, then reported', async () => {
    const h = harness()
    h.apple.answer(
      'GET apps',
      { status: 429, fixture: 'error-429' },
      { status: 500, fixture: 'error-500' },
      { status: 500, fixture: 'error-500' },
      { fixture: 'apps' },
    )
    expect(await h.client.appExists(BUNDLE_ID)).toBe('6400000001')
    expect(h.sleeps).toEqual([...RETRY_WAITS_MS])

    const failing = harness()
    failing.apple.answer('GET apps', { status: 500, fixture: 'error-500' })
    const error = (await failing.client.appExists(BUNDLE_ID).catch((e: unknown) => e)) as AppleError
    expect(error.status).toBe(500)
    expect(error.message).toBe('App Store Connect GET /v1/apps answered 500: An unexpected error occurred.')
    expect(failing.apple.count('GET apps')).toBe(4)
  })

  test("a refusal passes Apple's title and detail, with the status, and is not retried", async () => {
    const h = harness()
    h.apple.answer('GET apps', { status: 403, fixture: 'error-403' })
    const error = (await h.client.appExists(BUNDLE_ID).catch((e: unknown) => e)) as AppleError
    expect(error.status).toBe(403)
    expect(error.message).toContain('answered 403: This request is forbidden for security reasons.')
    expect(error.message).toContain('does not allow this request')
    expect(h.apple.count('GET apps')).toBe(1)
  })

  test('a lost connection says so without repeating the request or the token', async () => {
    const client = new AppleClient(
      { keyId: KEY_ID, issuerId: ISSUER, privateKey },
      {
        fetch: ((_url: unknown, init?: RequestInit) => {
          throw new Error(`socket closed: ${String((init?.headers as Record<string, string>).authorization)}`)
        }) as unknown as typeof fetch,
        sleep: async () => {},
      },
    )
    const error = (await client.appExists(BUNDLE_ID).catch((e: unknown) => e)) as AppleError
    expect(error.status).toBe(0)
    expect(error.message).toBe('App Store Connect GET /v1/apps could not be reached')
  })
})

function ipaFile(content = 'ipa-bytes-'.repeat(40)): { path: string; content: string } {
  const path = join(work, `Example-${Math.random().toString(36).slice(2)}.ipa`)
  writeFileSync(path, content)
  return { path, content }
}

describe('uploadIpa', () => {
  test('creates the upload and the file, sends every part, and marks the file uploaded with its MD5', async () => {
    const h = harness({ parts: 3 })
    const { path, content } = ipaFile()
    const digests = await fileDigests(path)
    expect(digests).toEqual({
      size: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
      md5: createHash('md5').update(content).digest('hex'),
    })
    await uploadIpa(h.client, {
      path,
      fileName: 'Example.ipa',
      appId: '6400000001',
      version: '2.4.0',
      buildNumber: 45,
      digests,
    })
    expect(h.apple.calls.map((call) => call.key)).toEqual([
      'POST buildUploads',
      'POST buildUploadFiles',
      'PUT part',
      'PUT part',
      'PUT part',
      'PATCH buildUploadFiles/:id',
    ])
    const [create, file, , , , patch] = h.apple.calls as [
      AppleCall,
      AppleCall,
      AppleCall,
      AppleCall,
      AppleCall,
      AppleCall,
    ]
    expect(JSON.parse(create.body)).toMatchObject({
      data: {
        type: 'buildUploads',
        attributes: { cfBundleShortVersionString: '2.4.0', cfBundleVersion: '45', platform: 'IOS' },
        relationships: { app: { data: { type: 'apps', id: '6400000001' } } },
      },
    })
    expect(JSON.parse(file.body)).toMatchObject({
      data: {
        attributes: { fileName: 'Example.ipa', fileSize: content.length, uti: 'com.apple.ipa' },
        relationships: { buildUpload: { data: { type: 'buildUploads', id: 'bu-0001' } } },
      },
    })
    expect(patch.url).toEndWith('/v1/buildUploadFiles/buf-0001')
    expect(JSON.parse(patch.body)).toMatchObject({
      data: { attributes: { uploaded: true, sourceFileChecksums: { file: { hash: digests.md5, algorithm: 'MD5' } } } },
    })
    const puts = h.apple.calls.filter((call) => call.key === 'PUT part')
    expect(puts.reduce((sum, call) => sum + call.bytes, 0)).toBe(content.length)
    expect(puts.map((call) => call.headers.get('x-amz-meta-part'))).toEqual(['1', '2', '3'])
  })

  test('the presigned PUTs carry no Authorization header, and the API calls do', async () => {
    const h = harness()
    const { path } = ipaFile()
    await uploadIpa(h.client, {
      path,
      fileName: 'Example.ipa',
      appId: '6400000001',
      version: '2.4.0',
      buildNumber: 45,
      digests: await fileDigests(path),
    })
    for (const call of h.apple.calls) {
      if (call.key === 'PUT part') {
        expect(call.authorization).toBeNull()
        expect(new URL(call.url).host).toBe(PART_HOST)
      } else {
        expect(call.authorization).toStartWith('Bearer ')
      }
    }
  })

  test("an Authorization header in Apple's own list is dropped", async () => {
    const h = harness()
    h.apple.answer('POST buildUploadFiles', {
      body: {
        data: {
          type: 'buildUploadFiles',
          id: 'buf-0001',
          attributes: {
            uploadOperations: [
              {
                method: 'PUT',
                url: `https://${PART_HOST}/p?${PRESIGNED_QUERY}`,
                offset: 0,
                length: 400,
                requestHeaders: [
                  { name: 'Authorization', value: 'Bearer something' },
                  { name: 'Content-Type', value: 'application/octet-stream' },
                ],
              },
            ],
          },
        },
      },
    })
    const { path } = ipaFile()
    await uploadIpa(h.client, {
      path,
      fileName: 'Example.ipa',
      appId: '1',
      version: '2.4.0',
      buildNumber: 45,
      digests: await fileDigests(path),
    })
    expect(h.apple.calls.find((call) => call.key === 'PUT part')?.authorization).toBeNull()
  })

  test('a part is retried on 5xx; a refused part is reported without its URL', async () => {
    const h = harness({ parts: 1 })
    const { path } = ipaFile()
    const input = async () => ({
      path,
      fileName: 'Example.ipa',
      appId: '1',
      version: '2.4.0',
      buildNumber: 45,
      digests: await fileDigests(path),
    })
    h.apple.answer('PUT part', { status: 503 }, { status: 200 })
    await uploadIpa(h.client, await input())
    expect(h.apple.count('PUT part')).toBe(2)
    expect(h.sleeps).toEqual([1000])

    const refused = harness({ parts: 1 })
    refused.apple.answer('PUT part', { status: 403 })
    const error = (await uploadIpa(refused.client, await input()).catch((e: unknown) => e)) as AppleError
    expect(error.message).toContain("Apple's upload server answered 403")
    expect(error.message).not.toContain(PART_HOST)
    expect(error.message).not.toContain(PRESIGNED_QUERY)
    expect(refused.apple.count('PATCH buildUploadFiles/:id')).toBe(0)
  })

  test('upload operations that do not cover the file are refused before any part is sent', async () => {
    const h = harness()
    h.apple.answer('POST buildUploadFiles', {
      body: {
        data: {
          type: 'buildUploadFiles',
          id: 'buf-0001',
          attributes: {
            uploadOperations: [
              { method: 'PUT', url: `https://${PART_HOST}/p`, offset: 0, length: 10, requestHeaders: [] },
            ],
          },
        },
      },
    })
    const { path } = ipaFile()
    const error = (await uploadIpa(h.client, {
      path,
      fileName: 'Example.ipa',
      appId: '1',
      version: '2.4.0',
      buildNumber: 45,
      digests: await fileDigests(path),
    }).catch((e: unknown) => e)) as AppleError
    expect(error.message).toContain('upload operations that do not fit the file')
    expect(h.apple.count('PUT part')).toBe(0)
    // A plain-http part is refused too.
    const http = harness()
    http.apple.answer('POST buildUploadFiles', {
      body: {
        data: {
          id: 'buf-0001',
          attributes: {
            uploadOperations: [
              { method: 'PUT', url: 'http://example.test/p', offset: 0, length: 400, requestHeaders: [] },
            ],
          },
        },
      },
    })
    expect(
      (
        (await uploadIpa(http.client, {
          path,
          fileName: 'Example.ipa',
          appId: '1',
          version: '2.4.0',
          buildNumber: 45,
          digests: await fileDigests(path),
        }).catch((e: unknown) => e)) as Error
      ).message,
    ).toContain('do not fit the file')
  })
})

describe('waitForBuild', () => {
  const input = { appId: '6400000001', uploadId: 'bu-0001', version: '2.4.0', buildNumber: 45, waitMs: 30 * 60_000 }

  test('polls every 30 seconds through the processing steps until the build is VALID', async () => {
    const h = harness()
    h.apple.answer(
      'GET builds',
      { fixture: 'builds-empty' },
      { fixture: 'build-processing' },
      { fixture: 'build-processing' },
      { fixture: 'build-valid' },
    )
    const result = await waitForBuild(h.client, input)
    expect(result).toMatchObject({ outcome: 'ready', build: { id: 'build-0045', processingState: 'VALID' } })
    expect(h.apple.count('GET builds')).toBe(4)
    expect(h.sleeps).toEqual([30_000, 30_000, 30_000])
  })

  test('FAILED and INVALID end the wait as failed', async () => {
    for (const name of ['build-failed', 'build-invalid']) {
      const h = harness()
      h.apple.answer('GET builds', { fixture: 'build-processing' }, { fixture: name })
      const result = await waitForBuild(h.client, input)
      expect(result.outcome).toBe('failed')
      expect(h.sleeps).toEqual([30_000])
    }
  })

  test('a FAILED upload with no build ends the wait with its errors; unknown states keep waiting', async () => {
    const h = harness()
    h.apple.answer('GET builds', { fixture: 'builds-empty' })
    h.apple.answer('GET buildUploads/:id', { fixture: 'build-upload' }, { fixture: 'build-upload-failed' })
    const result = await waitForBuild(h.client, input)
    expect(result).toMatchObject({ outcome: 'failed', build: null })
    expect((result as { detail: string }).detail).toContain('Apple rejected the upload: 90062: The bundle version')
    expect(h.sleeps).toEqual([30_000])
    const odd = harness()
    odd.apple.answer('GET builds', { fixture: 'builds-empty' })
    odd.apple.answer('GET buildUploads/:id', { body: { data: { attributes: { state: { state: 'SOMETHING_NEW' } } } } })
    expect((await waitForBuild(odd.client, { ...input, waitMs: 30_000 })).outcome).toBe('timeout')
    // Once a build is listed, the upload is not asked.
    const listed = harness()
    listed.apple.answer('GET builds', { fixture: 'build-valid' })
    await waitForBuild(listed.client, input)
    expect(listed.apple.count('GET buildUploads/:id')).toBe(0)
  })

  test('the wait ends when its time is up, with the last state Apple gave', async () => {
    const h = harness()
    h.apple.answer('GET builds', { fixture: 'build-processing' })
    const result = await waitForBuild(h.client, { ...input, waitMs: 60_000 })
    expect(result).toMatchObject({ outcome: 'timeout', build: { state: 'processing' } })
    // Polls at 0, 30 and 60 seconds.
    expect(h.apple.count('GET builds')).toBe(3)
    expect(h.sleeps).toEqual([30_000, 30_000])

    const none = harness()
    none.apple.answer('GET builds', { fixture: 'builds-empty' })
    expect(await waitForBuild(none.client, { ...input, waitMs: 0 })).toEqual({ outcome: 'timeout', build: null })
    expect(none.apple.count('GET builds')).toBe(1)
  })

  test('a token is signed again during a long wait, and is never used after it expired', async () => {
    const h = harness()
    h.apple.answer('GET builds', { fixture: 'build-processing' })
    const used: { at: number; token: string }[] = []
    // Each sleep moves the clock, as a real wait does.
    const slow = new AppleClient(
      { keyId: KEY_ID, issuerId: ISSUER, privateKey },
      {
        fetch: ((url: string, init?: RequestInit) => {
          used.push({ at: h.clock.now, token: String((init?.headers as Record<string, string>).authorization) })
          return h.apple.fetch(url, init)
        }) as typeof fetch,
        sleep: async (ms) => {
          h.clock.now += ms / 1000
        },
        now: () => h.clock.now,
      },
    )
    await waitForBuild(slow, { ...input, waitMs: 30 * 60_000 })
    expect(used).toHaveLength(61)
    expect(new Set(used.map((call) => call.token)).size).toBeGreaterThanOrEqual(2)
    for (const call of used) {
      const claims = decode(call.token.replace('Bearer ', '').split('.')[1] as string) as { iat: number; exp: number }
      expect(claims.exp).toBeGreaterThan(call.at)
      expect(claims.exp - claims.iat).toBeLessThanOrEqual(20 * 60)
    }
  })
})
