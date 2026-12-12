// The console's source-map routes (error-reports.md, "Console routes" and "Storing a map"): upload a release's composed
// map, and read it back. The device Worker never imports this file; `scripts/size-check.ts` fails if its keys appear in
// `dist/worker.js`.
import type { PutSourceMapResponse, SourceMapInfo } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { HttpError, badRequest, json } from './http'
import { actorOf } from './permissions'
import { AUDIT_INSERT } from './releases'
import { HashMismatchError, streamUploadBody } from './upload'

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

const SELECT = 'SELECT sha256, bytes, uploaded_at, uploaded_by FROM source_maps WHERE release_id = ?'

function toInfo(row: SourceMapRow): SourceMapInfo {
  return { bytes: row.bytes, sha256: row.sha256, uploadedAt: row.uploaded_at, uploadedBy: row.uploaded_by }
}

/** The release's `source_maps` row as the API shows it, or null. */
export async function readSourceMap(db: D1Database, releaseId: string): Promise<SourceMapInfo | null> {
  const row = await db.prepare(SELECT).bind(releaseId).first<SourceMapRow>()
  return row ? toInfo(row) : null
}

/** R2 refuses a body whose SHA-256 differs with error 10037 ("BadDigest"); the folder adapter throws its own class. */
function isHashMismatch(error: unknown): boolean {
  return error instanceof HashMismatchError || (error instanceof Error && /\(10037\)/.test(error.message))
}

/**
 * `PUT /v1/dash/releases/:id/source-map?sha256=<hex>[&replace=1]`: stores the gzip bytes at `maps/<id>`. The release
 * need not exist yet, because `torq publish` uploads the map first. The Worker never hashes the body: R2 (or the folder
 * adapter) checks it against `sha256` while it stores it.
 */
export async function putSourceMap({ env, request, url, principal }: DashContext, match: RegExpExecArray) {
  const id = decodeURIComponent(match[1] ?? '')
  if (!UUID.test(id)) throw badRequest('the release id must be a UUID')
  const sha256 = url.searchParams.get('sha256') ?? ''
  if (!SHA256.test(sha256)) throw badRequest('sha256 must be 64 hexadecimal characters')
  const replace = url.searchParams.get('replace') === '1'

  // The old hash for the audit row comes from this row, never from R2.
  const stored = await env.DB.prepare(SELECT).bind(id).first<SourceMapRow>()
  if (stored && !replace) throw new HttpError('conflict', 'this release already has a source map; send replace=1')

  const { body } = streamUploadBody(request, { maxBytes: MAX_MAP_BYTES })
  let object: { size: number }
  try {
    object = await env.BUNDLES.put(`maps/${id}`, body, {
      sha256: sha256.toLowerCase(),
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
  const hash = sha256.toLowerCase()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO source_maps (release_id, sha256, bytes, uploaded_at, uploaded_by) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (release_id) DO UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes,
         uploaded_at = excluded.uploaded_at, uploaded_by = excluded.uploaded_by`,
    ).bind(id, hash, object.size, at, actor),
    env.DB.prepare(
      `${AUDIT_INSERT} VALUES (?, ?, 'release.source_map', ?, json_object('bytes', ?, 'sha256', ?, 'replacedSha256', ?))`,
    ).bind(at, actor, id, object.size, hash, stored?.sha256 ?? null),
  ])
  const sourceMap: SourceMapInfo = { bytes: object.size, sha256: hash, uploadedAt: at, uploadedBy: actor }
  return json({ sourceMap } satisfies PutSourceMapResponse)
}

/**
 * `GET /v1/dash/releases/:id/source-map`: the stored gzip bytes. 404 when the release has no `source_maps` row or no
 * release row: a map uploaded for a release that was never created is not readable. The headers keep the bytes a
 * download that no browser opens as a page.
 */
export async function getSourceMap({ env }: DashContext, match: RegExpExecArray): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const [row, release] = await Promise.all([
    UUID.test(id) ? env.DB.prepare(SELECT).bind(id).first<SourceMapRow>() : null,
    UUID.test(id) ? env.DB.prepare('SELECT 1 AS found FROM releases WHERE id = ?').bind(id).first() : null,
  ])
  if (!row || !release) throw new HttpError('not_found', 'this release has no source map')
  const object = await env.BUNDLES.get(`maps/${id}`)
  if (!object) throw new HttpError('not_found', 'this release has no source map')
  return new Response(object.body, {
    headers: {
      'content-type': 'application/gzip',
      'content-length': String(object.size),
      'content-disposition': `attachment; filename="${id}.map.gz"`,
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=0',
      etag: `"${row.sha256}"`,
    },
  })
}
