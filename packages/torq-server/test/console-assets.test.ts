import { canonicalAssetList, sha256Hex, type AssetEntry } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { HashMismatchError } from '../src/upload'
import { storeAssetObject } from '../src/dash-assets'
import { adminHeaders, consoleCall } from './console-helpers'
import { call } from './helpers'
import { env } from './target'
import { auditFor, seedToken } from './token-helpers'

const MiB = 1024 * 1024
const json = { 'content-type': 'application/json' }

let counter = 0
/** File bytes no other test in this file made. */
function fileBytes(size = 40): Uint8Array {
  counter += 1
  const seed = `${crypto.randomUUID()}-${counter}`
  return new TextEncoder().encode(seed.padEnd(size, '.'))
}

function putFile(
  hash: string,
  bytes: Uint8Array,
  options: { headers?: Record<string, string>; length?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? adminHeaders) }
  if (options.length !== null) headers['content-length'] = options.length ?? String(bytes.byteLength)
  return consoleCall(`/v1/dash/assets/${hash}`, { method: 'PUT', headers, body: bytes })
}

async function upload(bytes: Uint8Array): Promise<string> {
  const hash = await sha256Hex(bytes)
  expect((await putFile(hash, bytes)).status).toBe(201)
  return hash
}

function putList(text: string, hash?: Promise<string> | string, headers: Record<string, string> = adminHeaders) {
  const bytes = new TextEncoder().encode(text)
  return (async () =>
    consoleCall(`/v1/dash/assets/${(await hash) ?? (await sha256Hex(bytes))}?kind=list`, {
      method: 'PUT',
      headers: { ...headers, 'content-length': String(bytes.byteLength) },
      body: bytes,
    }))()
}

function missing(hashes: unknown, headers: Record<string, string> = adminHeaders): Promise<Response> {
  return consoleCall('/v1/dash/assets/missing', {
    method: 'POST',
    headers: { ...json, ...headers },
    body: JSON.stringify({ sha256: hashes }),
  })
}

const rowFor = (hash: string) =>
  env.DB.prepare('SELECT sha256, size FROM asset_objects WHERE sha256 = ?').bind(hash).first<{ size: number }>()

const errorOf = async (response: Response) => (await response.json()) as { error: string; message: string }

/** A list of the given entries (sorted by key here), as the CLI would upload it. */
function listText(files: AssetEntry[]): string {
  return canonicalAssetList({ v: 1, files: [...files].sort((a, b) => (a.key < b.key ? -1 : 1)) })
}

describe('POST /v1/dash/assets/missing', () => {
  it('answers the absent hashes in request order', async () => {
    const stored = await upload(fileBytes())
    const absent = [await sha256Hex('absent-1'), await sha256Hex('absent-2')]
    const response = await missing([absent[1], stored, absent[0]])
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ missing: [absent[1], absent[0]] })
    expect(await (await missing([stored])).json()).toEqual({ missing: [] })
  })

  it('refuses more than 10,001 hashes, a duplicate, a malformed hash and an empty list with 400', async () => {
    const many = Array.from({ length: 10_002 }, (_, i) => i.toString(16).padStart(64, '0'))
    expect((await missing(many)).status).toBe(400)
    const full = many.slice(0, 10_001)
    const ok = await missing(full)
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { missing: string[] }).missing).toHaveLength(10_001)
    const hash = await sha256Hex('dup')
    expect((await missing([hash, hash])).status).toBe(400)
    expect((await missing(['xyz'])).status).toBe(400)
    expect((await missing([hash.toUpperCase()])).status).toBe(400)
    expect((await missing([])).status).toBe(400)
    expect((await missing('nope')).status).toBe(400)
    expect(await errorOf(await missing([hash, hash]))).toMatchObject({ error: 'invalid_request' })
  })

  it('needs release.upload: a viewer is 403', async () => {
    const viewer = await seedToken('pat', 'viewer')
    expect((await missing([await sha256Hex('v')], viewer.headers)).status).toBe(403)
  })
})

describe('PUT /v1/dash/assets/<sha256>', () => {
  it('stores a file with 201, answers a repeat with 200 and writes nothing the second time', async () => {
    const bytes = fileBytes(64)
    const hash = await sha256Hex(bytes)
    const first = await putFile(hash, bytes)
    expect(first.status).toBe(201)
    expect(await first.json()).toEqual({ sha256: hash, size: 64, stored: true })
    expect(await rowFor(hash)).toMatchObject({ size: 64 })

    const again = await putFile(hash, bytes)
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ sha256: hash, size: 64, stored: false })
    expect(await auditFor('assets.uploaded', hash)).toEqual([])
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM asset_objects WHERE sha256 = ?')
          .bind(hash)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1)
    expect(await auditFor('assets.uploaded', hash)).toEqual([])
  })

  it('a repeat is answered without reading the body: even a wrong body or no length is 200', async () => {
    const bytes = fileBytes()
    const hash = await upload(bytes)
    const response = await putFile(hash, new Uint8Array([1]), { length: null })
    expect(response.status).toBe(200)
  })

  it('a wrong body is 400 hash_mismatch and stores nothing', async () => {
    const hash = await sha256Hex('the real file')
    const response = await putFile(hash, fileBytes())
    expect(response.status).toBe(400)
    expect((await errorOf(response)).error).toBe('hash_mismatch')
    expect(await rowFor(hash)).toBeNull()
    expect(await env.BUNDLES.head(hash)).toBeNull()
  })

  it('a body shorter than its content-length is refused on Workers; the folder stores what it hashed, at its real size', async () => {
    const bytes = fileBytes(64)
    const hash = await sha256Hex(bytes)
    const response = await putFile(hash, bytes, { length: '100' })
    if (response.status >= 400) {
      expect(await rowFor(hash)).toBeNull()
      expect(await env.BUNDLES.head(hash)).toBeNull()
    } else {
      expect(await response.json()).toEqual({ sha256: hash, size: 64, stored: true })
      expect(await rowFor(hash)).toMatchObject({ size: 64 })
    }
  })

  it('refuses a missing content-length with 400 and a malformed hash with 400', async () => {
    const bytes = fileBytes()
    const hash = await sha256Hex(bytes)
    expect((await errorOf(await putFile(hash, bytes, { length: null }))).error).toBe('invalid_request')
    expect((await putFile('abc', bytes)).status).toBe(400)
    expect((await putFile(hash.toUpperCase(), bytes)).status).toBe(400)
    expect(await rowFor(hash)).toBeNull()
  })

  it('25 MiB is accepted and 25 MiB + 1 byte is 413', async () => {
    const hash = 'c'.repeat(64)
    const over = await putFile(hash, new Uint8Array(25 * MiB + 1))
    expect(over.status).toBe(413)
    expect((await errorOf(over)).error).toBe('payload_too_large')
    expect(await rowFor(hash)).toBeNull()

    const largest = new Uint8Array(25 * MiB).map((_, i) => i % 251)
    const largestHash = await sha256Hex(largest)
    const response = await putFile(largestHash, largest)
    expect(response.status).toBe(201)
    expect(await rowFor(largestHash)).toMatchObject({ size: 25 * MiB })
  })

  it('a body longer than its content-length is 413 and stores nothing', async () => {
    const bytes = fileBytes(64)
    const hash = await sha256Hex(bytes)
    const response = await putFile(hash, bytes, { length: '10' })
    expect(response.status).toBe(413)
    expect(await rowFor(hash)).toBeNull()
    expect(await env.BUNDLES.head(hash)).toBeNull()
  })

  it('a viewer token is 403 and stores nothing; a releaser token uploads', async () => {
    const bytes = fileBytes()
    const hash = await sha256Hex(bytes)
    const viewer = await seedToken('pat', 'viewer')
    expect((await putFile(hash, bytes, { headers: viewer.headers })).status).toBe(403)
    expect(await rowFor(hash)).toBeNull()
    const releaser = await seedToken('svc', 'releaser')
    expect((await putFile(hash, bytes, { headers: releaser.headers })).status).toBe(201)
  })

  it('a stored file is served by GET /v1/bundles/<sha256>', async () => {
    const bytes = fileBytes(90)
    const hash = await upload(bytes)
    const response = await call(`/v1/bundles/${hash}`)
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  it('refuses a kind other than list', async () => {
    const bytes = fileBytes()
    const hash = await sha256Hex(bytes)
    const response = await consoleCall(`/v1/dash/assets/${hash}?kind=pack`, {
      method: 'PUT',
      headers: { ...adminHeaders, 'content-length': String(bytes.byteLength) },
      body: bytes,
    })
    expect(response.status).toBe(400)
  })
})

describe('PUT /v1/dash/assets/<sha256>?kind=list', () => {
  async function entry(key: string, bytes: Uint8Array, from: 'update' | 'binary' = 'update'): Promise<AssetEntry> {
    return { key, sha256: await sha256Hex(bytes), size: bytes.byteLength, from }
  }

  it('stores a good list, serves it, and writes one audit row with its files and bytes', async () => {
    const a = fileBytes(100)
    const b = fileBytes(250)
    await upload(a)
    await upload(b)
    const files = [
      await entry('assets/a.png', a),
      await entry('assets/b.png', b),
      await entry('assets/copy-of-a.png', a),
      { key: 'assets/in-binary.png', sha256: await sha256Hex('in the binary'), size: 77, from: 'binary' as const },
    ]
    const text = listText(files)
    const hash = await sha256Hex(text)
    const response = await putList(text)
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({
      sha256: hash,
      size: new TextEncoder().encode(text).byteLength,
      stored: true,
    })
    expect(await rowFor(hash)).not.toBeNull()
    const rows = await auditFor('assets.uploaded', hash)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'admin-token', action: 'assets.uploaded', target: hash })
    expect(rows[0]?.detail).toEqual({ files: 2, bytes: 350 })

    const served = await call(`/v1/bundles/${hash}`)
    expect(await served.text()).toBe(text)

    // A repeat answers 200 and writes no second audit row.
    const again = await putList(text)
    expect(again.status).toBe(200)
    expect(((await again.json()) as { stored: boolean }).stored).toBe(false)
    expect(await auditFor('assets.uploaded', hash)).toHaveLength(1)
  })

  it('a list with a missing file is 409 with the missing hashes, and nothing is stored', async () => {
    const stored = fileBytes()
    await upload(stored)
    const lacking = fileBytes()
    const text = listText([await entry('a.png', stored), await entry('b.png', lacking)])
    const response = await putList(text)
    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: string; message: string; missing: string[] }
    expect(body.error).toBe('conflict')
    expect(body.missing).toEqual([await sha256Hex(lacking)])
    const hash = await sha256Hex(text)
    expect(await rowFor(hash)).toBeNull()
    expect(await env.BUNDLES.head(hash)).toBeNull()
    expect(await auditFor('assets.uploaded', hash)).toEqual([])
  })

  it('a list of binary-only entries needs no stored file', async () => {
    const text = listText([{ key: 'a.png', sha256: await sha256Hex(crypto.randomUUID()), size: 5, from: 'binary' }])
    expect((await putList(text)).status).toBe(201)
  })

  const h = (n: number) => n.toString(16).padStart(64, '0')
  const good = (key = 'a.png', n = 1, size = 5, from: unknown = 'update') => ({ key, sha256: h(n), size, from })
  const cases: [string, string, string][] = [
    ['list_too_large', JSON.stringify({ v: 1, files: [good()], pad: 'x'.repeat(2 * MiB) }), 'list_too_large'],
    ['json', '{"v":1,', 'json'],
    ['v', JSON.stringify({ v: 2, files: [good()] }), 'v'],
    ['top_level_key', JSON.stringify({ v: 1, files: [good()], packs: [] }), 'top_level_key'],
    ['files_count', JSON.stringify({ v: 1, files: [] }), 'files_count'],
    ['entry_fields', JSON.stringify({ v: 1, files: [{ ...good(), extra: 1 }] }), 'entry_fields'],
    ['key', JSON.stringify({ v: 1, files: [good('../a.png')] }), 'key'],
    ['key_order', JSON.stringify({ v: 1, files: [good('b.png', 1), good('a.png', 2)] }), 'key_order'],
    ['sha256', JSON.stringify({ v: 1, files: [{ ...good(), sha256: 'zz' }] }), 'sha256'],
    ['size', JSON.stringify({ v: 1, files: [good('a.png', 1, 0)] }), 'size'],
    ['from', JSON.stringify({ v: 1, files: [good('a.png', 1, 5, 'cdn')] }), 'from'],
    ['same_hash_size', JSON.stringify({ v: 1, files: [good('a.png', 1, 5), good('b.png', 1, 6)] }), 'same_hash_size'],
    ['file_too_large', JSON.stringify({ v: 1, files: [good('a.png', 1, 25 * MiB + 1)] }), 'file_too_large'],
    [
      'shipped_too_large',
      JSON.stringify({ v: 1, files: [0, 1, 2, 3, 4].map((i) => good(`f${i}.png`, i + 1, 21 * MiB)) }),
      'shipped_too_large',
    ],
  ]
  for (const [name, text, rule] of cases) {
    it(`a list that breaks ${name} is 400 naming the rule`, async () => {
      // 2 MiB + a few bytes is over the body cap, so that case is refused before it is parsed, as 413.
      const response = await putList(text)
      if (rule === 'list_too_large') {
        expect(response.status).toBe(413)
        return
      }
      expect(response.status).toBe(400)
      const body = await errorOf(response)
      expect(body.error).toBe('invalid_request')
      expect(body.message).toBe(`asset list is invalid: ${rule}`)
      expect(await rowFor(await sha256Hex(text))).toBeNull()
    })
  }

  it('a wrong hash on a list is 400 hash_mismatch', async () => {
    const text = listText([{ key: 'a.png', sha256: await sha256Hex('zz'), size: 5, from: 'binary' }])
    const response = await putList(text, 'd'.repeat(64))
    expect(response.status).toBe(400)
    expect((await errorOf(response)).error).toBe('hash_mismatch')
  })

  it('a viewer token is 403', async () => {
    const viewer = await seedToken('pat', 'viewer')
    const text = listText([{ key: 'a.png', sha256: await sha256Hex(crypto.randomUUID()), size: 5, from: 'binary' }])
    expect((await putList(text, undefined, viewer.headers)).status).toBe(403)
  })
})

describe('storeAssetObject', () => {
  const bodyOf = (bytes: Uint8Array) => ({ body: new Blob([bytes]).stream(), length: bytes.byteLength })

  /** A bucket whose `put` throws `error`, and whose `head` answers `found`. */
  function fakeBucket(error: unknown, found: { size: number } | null): R2Bucket {
    return {
      put: async () => {
        throw error
      },
      head: async () => found,
    } as unknown as R2Bucket
  }

  it('a put that throws and a head that finds the object: stored false, and the row is inserted once', async () => {
    const hash = await sha256Hex(`concurrent-${crypto.randomUUID()}`)
    const bucket = fakeBucket(new Error('put failed'), { size: 12 })
    expect(await storeAssetObject(bucket, env.DB, hash, bodyOf(fileBytes(12)))).toEqual({ stored: false })
    expect(await storeAssetObject(bucket, env.DB, hash, bodyOf(fileBytes(12)))).toEqual({ stored: false })
    const { results } = await env.DB.prepare('SELECT size FROM asset_objects WHERE sha256 = ?').bind(hash).all()
    expect(results).toEqual([{ size: 12 }])
  })

  it('a HashMismatchError with nothing stored is a 400 hash_mismatch and inserts no row', async () => {
    const hash = await sha256Hex(`mismatch-${crypto.randomUUID()}`)
    const bucket = fakeBucket(new HashMismatchError(), null)
    await expect(storeAssetObject(bucket, env.DB, hash, bodyOf(fileBytes()))).rejects.toMatchObject({
      code: 'hash_mismatch',
    })
    expect(await rowFor(hash)).toBeNull()
  })

  it('R2’s own mismatch error (10037) is a 400 hash_mismatch', async () => {
    const hash = await sha256Hex(`r2-${crypto.randomUUID()}`)
    const bucket = fakeBucket(new Error('put: The SHA-256 checksum you specified did not match (10037)'), null)
    await expect(storeAssetObject(bucket, env.DB, hash, bodyOf(fileBytes()))).rejects.toMatchObject({
      code: 'hash_mismatch',
    })
  })

  it('any other error is rethrown', async () => {
    const hash = await sha256Hex(`other-${crypto.randomUUID()}`)
    const failure = new Error('R2 is down')
    await expect(storeAssetObject(fakeBucket(failure, null), env.DB, hash, bodyOf(fileBytes()))).rejects.toBe(failure)
    expect(await rowFor(hash)).toBeNull()
  })
})
