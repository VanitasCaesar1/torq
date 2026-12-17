// The console's source-map routes (error-reports.md, "Console routes" and "Storing a map"): upload a release's composed
// map, and read it back. The device Worker never imports this file; `scripts/size-check.ts` fails if its keys appear in
// `dist/worker.js`.
import type { PutSourceMapResponse, SourceMapInfo } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { HttpError, badRequest, json } from './http'
import { actorOf } from './permissions'
import { AUDIT_INSERT } from './releases'
import { isHashMismatch, streamUploadBody } from './upload'

/** The most a stored (gzip) map may be. */
export const MAX_MAP_BYTES = 25 * 1024 * 1024

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/i

interface SourceMapRow {
  sha256: string
  bytes: number
  uploaded_at: string
  uploaded_by: string
}

/** The R2 key of a release's map with this hash. */
const mapKey = (id: string, sha256: string) => `maps/${id}/${sha256}`

const SELECT = 'SELECT sha256, bytes, uploaded_at, uploaded_by FROM source_maps WHERE release_id = ?'

function toInfo(row: SourceMapRow): SourceMapInfo {
  return { bytes: row.bytes, sha256: row.sha256, uploadedAt: row.uploaded_at, uploadedBy: row.uploaded_by }
}

/** The release's `source_maps` row as the API shows it, or null. */
export async function readSourceMap(db: D1Database, releaseId: string): Promise<SourceMapInfo | null> {
  const row = await db.prepare(SELECT).bind(releaseId).first<SourceMapRow>()
  return row ? toInfo(row) : null
}

/**
 * `PUT /v1/dash/releases/:id/source-map?sha256=<hex>[&replace=1]`: stores the gzip bytes at `maps/<id>/<sha256>`. The
 * release need not exist yet, because `torq publish` uploads the map first. The Worker never hashes the body: R2 (or the
 * folder adapter) checks it against `sha256` while it stores it. The key holds the hash, so two uploads for one release
 * never overwrite each other's object, and the row decides which one is the map.
 */
export async function putSourceMap({ env, request, url, principal }: DashContext, match: RegExpExecArray) {
  const id = decodeURIComponent(match[1] ?? '')
  if (!UUID.test(id)) throw badRequest('the release id must be a UUID')
  const sha256 = url.searchParams.get('sha256') ?? ''
  if (!SHA256.test(sha256)) throw badRequest('sha256 must be 64 hexadecimal characters')
  const replace = url.searchParams.get('replace') === '1'

  const hash = sha256.toLowerCase()
  // The old hash for the audit row comes from this row, never from R2.
  const stored = await env.DB.prepare(SELECT).bind(id).first<SourceMapRow>()
  if (stored && !replace) {
    // The same bytes again is a retry: the map is stored, so answer as the first upload did and write nothing.
    if (stored.sha256 === hash) return json({ sourceMap: toInfo(stored) } satisfies PutSourceMapResponse)
    throw new HttpError('conflict', 'this release already has a source map; send replace=1')
  }

  const { body } = streamUploadBody(request, { maxBytes: MAX_MAP_BYTES })
  let object: { size: number }
  try {
    object = await env.BUNDLES.put(mapKey(id, hash), body, {
      sha256: hash,
      httpMetadata: { contentType: 'application/gzip' },
    })
  } catch (error) {
    if (isHashMismatch(error)) throw new HttpError('hash_mismatch', 'the body does not have the SHA-256 sent with it')
    // A body past its `content-length` fails the stream with a 413 that R2 passes on as a copy.
    if ((error as { code?: unknown } | null)?.code === 'payload_too_large') {
      throw new HttpError('payload_too_large', 'the body is longer than its content-length')
    }
    throw error
  }

  const at = requestNow(env, request).toISOString()
  const actor = actorOf(principal)
  // Without `replace=1` the insert leaves an existing row alone, so a second upload that passed the read above is refused
  // here, in the write. The audit row is written only when the map row was.
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO source_maps (release_id, sha256, bytes, uploaded_at, uploaded_by) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (release_id) DO ${
         replace
           ? `UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes,
         uploaded_at = excluded.uploaded_at, uploaded_by = excluded.uploaded_by`
           : 'NOTHING'
       }`,
    ).bind(id, hash, object.size, at, actor),
    env.DB.prepare(
      `${AUDIT_INSERT} SELECT ?, ?, 'release.source_map', ?, json_object('bytes', ?, 'sha256', ?, 'replacedSha256', ?)
       WHERE changes() = 1`,
    ).bind(at, actor, id, object.size, hash, stored?.sha256 ?? null),
  ])
  // The object this request stored stays: it is under its own hash, and the winner of the race may be the same bytes.
  if (results[0]?.meta.changes === 0) {
    // The same bytes won the race: this is a retry of an upload that is stored, not a conflict.
    const winner = await env.DB.prepare(SELECT).bind(id).first<SourceMapRow>()
    if (winner?.sha256 === hash) return json({ sourceMap: toInfo(winner) } satisfies PutSourceMapResponse)
    throw new HttpError('conflict', 'this release already has a source map; send replace=1')
  }
  const sourceMap: SourceMapInfo = { bytes: object.size, sha256: hash, uploadedAt: at, uploadedBy: actor }
  return json({ sourceMap } satisfies PutSourceMapResponse)
}

/**
 * `GET /v1/dash/releases/:id/source-map`: the stored gzip bytes. 404 when the release has no `source_maps` row or no
 * release row: a map uploaded for a release that was never created is not readable. The headers keep the bytes a
 * download that no browser opens as a page.
 */
export async function getSourceMap({ env, request }: DashContext, match: RegExpExecArray): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const [row, release] = await Promise.all([
    UUID.test(id) ? env.DB.prepare(SELECT).bind(id).first<SourceMapRow>() : null,
    UUID.test(id) ? env.DB.prepare('SELECT 1 AS found FROM releases WHERE id = ?').bind(id).first() : null,
  ])
  if (!row || !release) throw new HttpError('not_found', 'this release has no source map')
  const etag = `"${row.sha256}"`
  const headers = {
    'content-disposition': `attachment; filename="${id}.map.gz"`,
    'content-security-policy': 'sandbox',
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=0',
    etag,
  }
  // The browser revalidates its copy on each load. The hash names the bytes, so a match needs no read from the bucket and
  // no new download of a map of up to 25 MiB.
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers })
  const object = await env.BUNDLES.get(mapKey(id, row.sha256))
  if (!object) throw new HttpError('not_found', 'this release has no source map')
  return new Response(object.body, {
    headers: { ...headers, 'content-type': 'application/gzip', 'content-length': String(object.size) },
  })
}
