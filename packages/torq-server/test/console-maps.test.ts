import { sha256Hex, type ReleaseResponse } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { adminHeaders, consoleCall } from './console-helpers'
import { call, freshApp, publish, uuidv7 } from './helpers'
import { env, listKeys } from './target'
import { auditFor, seedToken, type SeededToken } from './token-helpers'

const MiB = 1024 * 1024

/** A gzip-looking body: the server never opens it, so any bytes do. */
function mapBytes(seed: number, size = 64): Uint8Array {
  return new Uint8Array(size).map((_, i) => (i * 7 + seed) % 256)
}

interface PutOptions {
  sha256?: string
  replace?: boolean
  headers?: Record<string, string>
}

async function putMap(id: string, bytes: Uint8Array, options: PutOptions = {}): Promise<Response> {
  const hash = options.sha256 ?? (await sha256Hex(bytes))
  return consoleCall(`/v1/dash/releases/${id}/source-map?sha256=${hash}${options.replace ? '&replace=1' : ''}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/gzip',
      'content-length': String(bytes.byteLength),
      ...(options.headers ?? adminHeaders),
    },
    body: bytes,
  })
}

const getMap = (id: string, headers: Record<string, string> = adminHeaders) =>
  consoleCall(`/v1/dash/releases/${id}/source-map`, { headers })

async function rowFor(id: string): Promise<{ sha256: string; bytes: number; uploaded_by: string } | null> {
  return env.DB.prepare('SELECT sha256, bytes, uploaded_by FROM source_maps WHERE release_id = ?').bind(id).first()
}

const bearer = (token: SeededToken) => token.headers

describe('PUT and GET /v1/dash/releases/:id/source-map', () => {
  it('a map uploaded before its release exists is readable once the release exists', async () => {
    const app = freshApp()
    const id = uuidv7()
    const bytes = mapBytes(1)
    const response = await putMap(id, bytes)
    expect(response.status).toBe(200)
    const { sourceMap } = (await response.json()) as { sourceMap: Record<string, unknown> }
    expect(sourceMap).toMatchObject({ bytes: 64, sha256: await sha256Hex(bytes), uploadedBy: 'admin-token' })
    expect(sourceMap.uploadedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    // No release yet: nothing to read.
    expect((await getMap(id)).status).toBe(404)

    await publish({ appId: app, id })
    const read = await getMap(id)
    expect(read.status).toBe(200)
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(bytes)

    const detail = (await (
      await consoleCall(`/v1/dash/releases/${id}`, { headers: adminHeaders })
    ).json()) as ReleaseResponse
    expect(detail.sourceMap).toEqual(sourceMap)
  })

  it('a release with no map has sourceMap null, and its map route is 404', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app })
    expect((await getMap(id)).status).toBe(404)
    const detail = (await (
      await consoleCall(`/v1/dash/releases/${id}`, { headers: adminHeaders })
    ).json()) as ReleaseResponse
    expect(detail.sourceMap).toBeNull()
  })

  it('the GET answer has every header of the routes table', async () => {
    const app = freshApp()
    const id = uuidv7()
    const bytes = mapBytes(2, 300)
    await putMap(id, bytes)
    await publish({ appId: app, id })
    const response = await getMap(id)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/gzip')
    expect(response.headers.get('content-encoding')).toBeNull()
    expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${id}.map.gz"`)
    expect(response.headers.get('content-security-policy')).toBe('sandbox')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('cache-control')).toBe('private, max-age=0')
    expect(response.headers.get('etag')).toBe(`"${await sha256Hex(bytes)}"`)
    expect(response.headers.get('content-length')).toBe('300')
  })

  it('a GET with the stored etag in if-none-match gets 304 and no body; another etag gets the map', async () => {
    const app = freshApp()
    const id = uuidv7()
    const bytes = mapBytes(3, 2048)
    await putMap(id, bytes)
    await publish({ appId: app, id })
    const etag = `"${await sha256Hex(bytes)}"`
    const same = await getMap(id, { ...adminHeaders, 'if-none-match': etag })
    expect(same.status).toBe(304)
    expect((await same.arrayBuffer()).byteLength).toBe(0)
    expect(same.headers.get('etag')).toBe(etag)
    expect(same.headers.get('cache-control')).toBe('private, max-age=0')
    const other = await getMap(id, { ...adminHeaders, 'if-none-match': `"${'0'.repeat(64)}"` })
    expect(other.status).toBe(200)
    expect((await other.arrayBuffer()).byteLength).toBe(2048)
  })

  it('a second PUT without replace=1 gives 409 and keeps the first map', async () => {
    const id = uuidv7()
    const first = mapBytes(3)
    await putMap(id, first)
    const second = await putMap(id, mapBytes(4))
    expect(second.status).toBe(409)
    expect(((await second.json()) as { error: string }).error).toBe('conflict')
    expect(await rowFor(id)).toMatchObject({ sha256: await sha256Hex(first) })
    const stored = await env.BUNDLES.get(`maps/${id}/${await sha256Hex(first)}`)
    expect(new Uint8Array(await new Response(stored?.body).arrayBuffer())).toEqual(first)
    expect(await auditFor('release.source_map', id)).toHaveLength(1)
  })

  it('two uploads that run together without replace=1 leave one map, one audit row and one 409', async () => {
    const id = uuidv7()
    const first = mapBytes(20)
    const second = mapBytes(21)
    const statuses = (await Promise.all([putMap(id, first), putMap(id, second)])).map((response) => response.status)
    expect(statuses.sort()).toEqual([200, 409])
    const row = await rowFor(id)
    const winner = row?.sha256 === (await sha256Hex(first)) ? first : second
    expect(row).toMatchObject({ sha256: await sha256Hex(winner) })
    expect(await auditFor('release.source_map', id)).toHaveLength(1)
    await publish({ appId: freshApp(), id })
    expect(new Uint8Array(await (await getMap(id)).arrayBuffer())).toEqual(winner)
  })

  it('an upload of the stored bytes, alone or together with the first, answers 200 and adds no audit row', async () => {
    const id = uuidv7()
    const bytes = mapBytes(30)
    const together = (await Promise.all([putMap(id, bytes), putMap(id, bytes)])).map((response) => response.status)
    expect(together).toEqual([200, 200])
    const again = await putMap(id, bytes)
    expect(again.status).toBe(200)
    expect(((await again.json()) as { sourceMap: { sha256: string } }).sourceMap.sha256).toBe(await sha256Hex(bytes))
    expect(await auditFor('release.source_map', id)).toHaveLength(1)
  })

  it('replace=1 replaces the map, and the audit row holds both hashes', async () => {
    const id = uuidv7()
    const first = mapBytes(5)
    const second = mapBytes(6, 80)
    await putMap(id, first)
    const response = await putMap(id, second, { replace: true })
    expect(response.status).toBe(200)
    expect(await rowFor(id)).toMatchObject({ sha256: await sha256Hex(second), bytes: 80 })
    const stored = await env.BUNDLES.get(`maps/${id}/${await sha256Hex(second)}`)
    expect(new Uint8Array(await new Response(stored?.body).arrayBuffer())).toEqual(second)
    const rows = await auditFor('release.source_map', id)
    expect(rows.map((row) => row.detail)).toEqual([
      { bytes: 64, sha256: await sha256Hex(first), replacedSha256: null },
      { bytes: 80, sha256: await sha256Hex(second), replacedSha256: await sha256Hex(first) },
    ])
    expect(rows[1]).toMatchObject({ actor: 'admin-token', action: 'release.source_map', target: id })
  })

  it('a wrong sha256 gives 400 hash_mismatch and stores neither row nor object', async () => {
    const id = uuidv7()
    const response = await putMap(id, mapBytes(7), { sha256: 'a'.repeat(64) })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('hash_mismatch')
    expect(await rowFor(id)).toBeNull()
    expect(await listKeys(`maps/${id}/`)).toEqual([])
    expect(await auditFor('release.source_map', id)).toEqual([])
  })

  it('a wrong sha256 on a replace keeps the stored map', async () => {
    const id = uuidv7()
    const first = mapBytes(8)
    await putMap(id, first)
    const response = await putMap(id, mapBytes(9), { sha256: 'b'.repeat(64), replace: true })
    expect(response.status).toBe(400)
    expect(await rowFor(id)).toMatchObject({ sha256: await sha256Hex(first) })
  })

  it('refuses a release id that is not a UUID and a sha256 that is not 64 hex characters', async () => {
    expect((await putMap('not-a-uuid', mapBytes(1))).status).toBe(400)
    expect((await putMap(uuidv7(), mapBytes(1), { sha256: 'abc' })).status).toBe(400)
    expect((await getMap('not-a-uuid')).status).toBe(404)
  })

  it('refuses an upload with no content-length with 400 invalid_request', async () => {
    const id = uuidv7()
    const bytes = mapBytes(1)
    const response = await consoleCall(`/v1/dash/releases/${id}/source-map?sha256=${await sha256Hex(bytes)}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: bytes,
    })
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe('invalid_request')
    expect(await rowFor(id)).toBeNull()
  })

  it('26 MiB gives 413 and stores nothing; 25 MiB is accepted', async () => {
    const id = uuidv7()
    const big = new Uint8Array(26 * MiB)
    const response = await putMap(id, big, { sha256: 'c'.repeat(64) })
    expect(response.status).toBe(413)
    expect(((await response.json()) as { error: string }).error).toBe('payload_too_large')
    expect(await rowFor(id)).toBeNull()
    expect(await listKeys(`maps/${id}/`)).toEqual([])

    const largest = new Uint8Array(25 * MiB).map((_, i) => i % 251)
    expect((await putMap(id, largest)).status).toBe(200)
    expect(await rowFor(id)).toMatchObject({ bytes: 25 * MiB })
  })

  it('a body longer than its content-length gives 413 and stores nothing', async () => {
    const id = uuidv7()
    const bytes = mapBytes(12, 64)
    const response = await consoleCall(`/v1/dash/releases/${id}/source-map?sha256=${await sha256Hex(bytes)}`, {
      method: 'PUT',
      headers: { ...adminHeaders, 'content-length': '10' },
      body: bytes,
    })
    expect(response.status).toBe(413)
    expect(await rowFor(id)).toBeNull()
    expect(await listKeys(`maps/${id}/`)).toEqual([])
  })

  it('a viewer token reads and gets 403 on upload; a releaser service token uploads', async () => {
    const app = freshApp()
    const id = uuidv7()
    await publish({ appId: app, id })
    const bytes = mapBytes(10)
    const viewer = await seedToken('pat', 'viewer')
    const forbidden = await putMap(id, bytes, { headers: bearer(viewer) })
    expect(forbidden.status).toBe(403)
    expect(await rowFor(id)).toBeNull()

    const releaser = await seedToken('svc', 'releaser')
    const uploaded = await putMap(id, bytes, { headers: bearer(releaser) })
    expect(uploaded.status).toBe(200)
    expect(await rowFor(id)).toMatchObject({ uploaded_by: `svc:${releaser.id}` })
    expect(await auditFor('release.source_map', id)).toMatchObject([{ actor: `svc:${releaser.id}` }])

    const read = await getMap(id, bearer(viewer))
    expect(read.status).toBe(200)
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(bytes)
  })

  it('needs a sign-in', async () => {
    const response = await consoleCall(`/v1/dash/releases/${uuidv7()}/source-map`)
    expect(response.status).toBe(401)
  })

  it('the device Worker does not serve a map key: GET /v1/bundles/<map key> gives 404', async () => {
    const id = uuidv7()
    await putMap(id, mapBytes(11))
    expect((await call(`/v1/bundles/maps/${id}/${await sha256Hex(mapBytes(11))}`)).status).toBe(404)
    expect((await call(`/v1/bundles/maps/${id}`)).status).toBe(404)
    expect((await call(`/v1/bundles/${id}`)).status).toBe(404)
  })
})
